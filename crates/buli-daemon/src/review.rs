//! Review phase: automatic end-to-end run, the agent's report, and the manual-test checklist.

use crate::run::{package_manager, read_buli_yaml};
use crate::util::{new_id, now_ms, str_of};
use crate::{git, Core, Buli};
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::path::Path;

/// The e2e command for a checkout: `e2e.command` in buli.yaml, else a conventional package.json script.
pub fn e2e_command(dir: &Path) -> Option<String> {
    if let Some(y) = read_buli_yaml(dir) {
        if let Some(c) = y.get("e2e").and_then(|e| e.get("command")).and_then(|c| c.as_str()) {
            return Some(c.to_string());
        }
    }
    let pkg: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("package.json")).ok()?).ok()?;
    let scripts = pkg["scripts"].as_object()?;
    ["e2e", "test:e2e", "test"].iter().find(|n| scripts.contains_key(**n)).map(|n| format!("{} {n}", package_manager(dir)))
}

/// A fresh worktree has no `node_modules`: the suite would then pick up global tools (another
/// Vite, no Playwright) and fail for reasons that have nothing to do with the change. Returns the
/// install command to run first, or None when dependencies are there or not needed.
pub fn install_command(dir: &Path) -> Option<&'static str> {
    if !dir.join("package.json").exists() || dir.join("node_modules").exists() {
        return None;
    }
    Some(if dir.join("pnpm-lock.yaml").exists() {
        "pnpm install --frozen-lockfile"
    } else if dir.join("yarn.lock").exists() {
        "yarn install --frozen-lockfile"
    } else if dir.join("bun.lockb").exists() || dir.join("bun.lock").exists() {
        "bun install"
    } else if dir.join("package-lock.json").exists() {
        "npm ci"
    } else {
        "npm install"
    })
}

/// Best-effort extraction of per-test results from common reporters (✓/✘ lines, TAP, PASS/FAIL).
pub fn parse_results(output: &str) -> Vec<Value> {
    let re = regex::Regex::new(r"^\s*(?P<mark>✓|✔|√|ok|PASS|passed|✘|✗|×|✕|not ok|FAIL|failed)\s+(?:\d+\s+)?(?:-\s+)?(?P<name>.+?)(?:\s+\(?(?P<dur>\d+(?:\.\d+)?\s?m?s)\)?)?\s*$").unwrap();
    let ansi = regex::Regex::new(r"\x1b\[[0-9;]*[A-Za-z]").unwrap();
    let mut out = Vec::new();
    for raw in output.lines() {
        let line = ansi.replace_all(raw, "");
        let Some(c) = re.captures(&line) else { continue };
        let mark = &c["mark"];
        let name = c["name"].trim();
        if name.len() < 3 || name.starts_with("tests") || name.starts_with("Tests") {
            continue;
        }
        let pass = matches!(mark, "✓" | "✔" | "√" | "ok" | "PASS" | "passed");
        let result = if !pass { "fail" } else if line.to_lowercase().contains("flaky") { "flaky" } else { "pass" };
        let (name, file) = match name.split_once(" › ") {
            Some((f, n)) if f.contains('.') => (n.to_string(), f.to_string()),
            _ => (name.to_string(), String::new()),
        };
        out.push(json!({ "name": name, "file": file, "duration": c.name("dur").map(|d| d.as_str()).unwrap_or(""), "result": result }));
        if out.len() >= 300 {
            break;
        }
    }
    out
}

impl Buli {
    /// Run the e2e suite for the session's checkout. `auto` marks runs triggered by entering Review.
    pub async fn e2e_start(self: &Core, session_id: &str, auto: bool) -> Result<Value> {
        let s = self.session(session_id)?;
        let cwd = self.session_cwd(&s);
        let id = new_id("e2e");
        let changed = git::changes(&cwd, str_of(&s, "base"), false).await.unwrap_or_default().len();
        let install = install_command(&cwd);
        let mut reason = format!("{} · {changed} file(s) changed on this branch", if auto { "Triggered automatically when Review started" } else { "Re-run on request" });
        if install.is_some() {
            reason.push_str(" · dependencies installed first");
        }
        let Some(command) = e2e_command(&cwd) else {
            self.store.exec(
                "INSERT INTO e2e_runs (id, session_id, command, reason, started_at, ended_at, status, output) VALUES (?, ?, '', ?, ?, ?, 'skipped', ?)",
                &[json!(id), json!(session_id), json!("No end-to-end command found. Add `e2e.command` to buli.yaml, or an `e2e` script to package.json."), json!(now_ms()), json!(now_ms()), json!("")],
            )?;
            self.changed();
            return Ok(json!({ "id": id, "status": "skipped" }));
        };
        self.store.exec(
            "INSERT INTO e2e_runs (id, session_id, command, reason, started_at, status) VALUES (?, ?, ?, ?, ?, 'running')",
            &[json!(id), json!(session_id), json!(command), json!(reason), json!(now_ms())],
        )?;
        self.changed();
        let buli = self.clone();
        let (rid, cmd) = (id.clone(), match install {
            Some(i) => format!("{i} && {command}"),
            None => command.clone(),
        });
        tokio::spawn(async move {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
            // Its own process group, so skipping the run stops the whole tree (pnpm, browsers…).
            let child = tokio::process::Command::new(shell)
                .args(["-l", "-c", &cmd])
                .current_dir(&cwd)
                .env("PATH", crate::agents_detect::augmented_path())
                .env("CI", "1")
                .env("FORCE_COLOR", "0")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .process_group(0)
                .kill_on_drop(true)
                .spawn();
            let out = match child {
                Ok(child) => {
                    let pid = child.id();
                    let wait = child.wait_with_output();
                    tokio::pin!(wait);
                    loop {
                        tokio::select! {
                            o = &mut wait => break o,
                            _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {
                                let running = buli.store.scalar_i64("SELECT COUNT(*) FROM e2e_runs WHERE id = ? AND status = 'running'", &[json!(rid)]).unwrap_or(1) > 0;
                                if !running {
                                    if let Some(pid) = pid {
                                        unsafe { libc::killpg(pid as i32, libc::SIGTERM) };
                                    }
                                    return;
                                }
                            }
                        }
                    }
                }
                Err(e) => Err(e),
            };
            let (status, text) = match out {
                Ok(o) => {
                    let mut t = String::from_utf8_lossy(&o.stdout).to_string();
                    t.push_str(&String::from_utf8_lossy(&o.stderr));
                    (if o.status.success() { "passed" } else { "failed" }, t)
                }
                Err(e) => ("failed", format!("Could not run `{cmd}`: {e}")),
            };
            let results = parse_results(&text);
            let tail: String = text.chars().rev().take(20_000).collect::<String>().chars().rev().collect();
            let _ = buli.store.exec(
                "UPDATE e2e_runs SET status = ?, ended_at = ?, results_json = ?, output = ? WHERE id = ? AND status = 'running'",
                &[json!(status), json!(now_ms()), json!(json!(results).to_string()), json!(tail), json!(rid)],
            );
            buli.changed();
        });
        Ok(json!({ "id": id, "status": "running" }))
    }

    /// The user chose not to wait for the suite: the run is marked stopped and its processes end.
    pub fn e2e_skip(&self, session_id: &str) -> Result<()> {
        let n = self.store.exec("UPDATE e2e_runs SET status = 'stopped', ended_at = ? WHERE session_id = ? AND status = 'running'", &[json!(now_ms()), json!(session_id)])?;
        if n == 0 {
            return Err(anyhow!("No end-to-end run in progress"));
        }
        self.changed();
        Ok(())
    }

    /// Whether entering Review starts the suite by itself. Kept per space; on unless switched off.
    pub fn e2e_auto(&self, session_id: &str) -> Result<bool> {
        let s = self.session(session_id)?;
        Ok(self.store.setting(&format!("autoE2e:{}", str_of(&s, "spaceId").unwrap_or_default())) != Some(json!(false)))
    }

    pub fn e2e_set_auto(&self, session_id: &str, auto: bool) -> Result<()> {
        let s = self.session(session_id)?;
        self.store.set_setting(&format!("autoE2e:{}", str_of(&s, "spaceId").unwrap_or_default()), &json!(auto))?;
        self.changed();
        Ok(())
    }

    /// Everything the Review view shows, in one object.
    /// An "Ask AI" block of the manual code review: its own Claude conversation, anchored to
    /// lines of the session's diff and run in the session's folder. Sent its first message by the UI.
    pub fn review_chat_create(&self, p: &Value) -> Result<Value> {
        let parent_id = str_of(p, "sessionId").ok_or_else(|| anyhow!("sessionId required"))?;
        let s = self.session(parent_id)?;
        if s["spaceKind"] != "dev" {
            anyhow::bail!("Code review is for Development sessions.");
        }
        if !s["worktreeRemovedAt"].is_null() {
            anyhow::bail!("The worktree was removed — this session is read-only.");
        }
        let path = str_of(p, "path").filter(|x| !x.is_empty()).ok_or_else(|| anyhow!("path required"))?;
        let side = if str_of(p, "side") == Some("old") { "old" } else { "new" };
        let from = p["from"].as_i64().unwrap_or(1).max(1);
        let to = p["to"].as_i64().unwrap_or(from).max(from);
        let text = p["text"].as_str().unwrap_or_default();
        let anchor = json!({ "path": path, "side": side, "from": from, "to": to, "text": crate::util::truncate(text, 20_000) });
        let id = new_id("ses");
        let now = now_ms();
        let name = path.rsplit('/').next().unwrap_or(path);
        let title = if from == to { format!("{name}:{from}") } else { format!("{name}:{from}-{to}") };
        self.store.exec(
            "INSERT INTO sessions (id, section_id, title, status, branch, provider_session_id, model, effort, fast, permission_mode, provisional, surface, cwd, review_of, anchor_json, created_at, updated_at) \
             VALUES (?, ?, ?, 'idle', ?, ?, ?, ?, ?, ?, 0, 'review', ?, ?, ?, ?, ?)",
            &[
                json!(id),
                s["sectionId"].clone(),
                json!(title),
                s["branch"].clone(),
                json!(crate::util::new_uuid()),
                // The composer's choices, else the reviewed session's.
                str_of(p, "model").map(|m| json!(m)).unwrap_or_else(|| s["model"].clone()),
                str_of(p, "effort").map(|m| json!(m)).unwrap_or_else(|| s["effort"].clone()),
                p.get("fast").and_then(|f| f.as_bool()).map(|f| json!(f)).unwrap_or_else(|| s["fast"].clone()),
                self.checked_mode(str_of(p, "permissionMode"))?.map(|m| json!(m)).unwrap_or_else(|| s["permissionMode"].clone()),
                json!(self.session_cwd(&s).to_string_lossy()),
                json!(parent_id),
                json!(anchor.to_string()),
                json!(now),
                json!(now),
            ],
        )?;
        self.changed();
        Ok(json!({ "id": id }))
    }

    pub async fn review_get(&self, session_id: &str) -> Result<Value> {
        let report = self.store.row("SELECT payload_json FROM review_reports WHERE session_id = ?", &[json!(session_id)])?.map(|r| r["payload"].clone()).unwrap_or(json!({}));
        let run = self.store.row(
            "SELECT id, command, reason, started_at, ended_at, status, results_json, output FROM e2e_runs WHERE session_id = ? ORDER BY started_at DESC LIMIT 1",
            &[json!(session_id)],
        )?;
        let manual = self.store.rows(
            "SELECT id, title, why, platform, setup_json, steps_json, expect_json, done_at FROM manual_tests WHERE session_id = ? ORDER BY position",
            &[json!(session_id)],
        )?;
        Ok(json!({
            "e2e": run,
            "autoE2e": self.e2e_auto(session_id)?,
            "findings": report.get("findings").cloned().unwrap_or(json!([])),
            "regressions": report.get("regressions").cloned().unwrap_or(json!([])),
            "perf": report.get("perf").cloned().unwrap_or(json!([])),
            "hasReport": report.get("findings").is_some(),
            "manual": manual,
        }))
    }

    pub fn manual_toggle(&self, test_id: &str) -> Result<()> {
        let t = self.store.row("SELECT session_id, done_at FROM manual_tests WHERE id = ?", &[json!(test_id)])?.ok_or_else(|| anyhow!("Test not found"))?;
        let next = if t["doneAt"].is_null() { json!(now_ms()) } else { Value::Null };
        self.store.exec("UPDATE manual_tests SET done_at = ? WHERE id = ?", &[next, json!(test_id)])?;
        self.changed();
        Ok(())
    }

    /// Summary view payload: the agent's summary plus the files actually touched (works without a PR).
    pub async fn summary_get(&self, session_id: &str) -> Result<Value> {
        let s = self.session(session_id)?;
        let doc = self.store.row("SELECT payload_json FROM summaries WHERE session_id = ?", &[json!(session_id)])?.map(|r| r["payload"].clone());
        let files = if s["spaceKind"] == "dev" { git::changes(&self.session_cwd(&s), str_of(&s, "base"), false).await.unwrap_or_default() } else { vec![] };
        Ok(json!({ "doc": doc, "files": files }))
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn a_fresh_worktree_installs_dependencies_before_the_suite() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(install_command(d.path()), None, "no package.json, nothing to install");
        std::fs::write(d.path().join("package.json"), "{}").unwrap();
        assert_eq!(install_command(d.path()), Some("npm install"));
        std::fs::write(d.path().join("pnpm-lock.yaml"), "").unwrap();
        assert_eq!(install_command(d.path()), Some("pnpm install --frozen-lockfile"));
        std::fs::create_dir(d.path().join("node_modules")).unwrap();
        assert_eq!(install_command(d.path()), None, "already installed");
    }
    use super::*;

    #[test]
    fn parses_common_reporters() {
        let out = "  ✓ board.spec.ts › drags a card (2.4s)\n  ✘ inbox.spec.ts › links back to the thread (1.7s)\nok 3 - keeps order\nnot ok 4 - syncs\nPASS src/a.test.ts\n  1 passed\n";
        let r = parse_results(out);
        assert_eq!(r.len(), 5);
        assert_eq!(r[0]["name"], "drags a card");
        assert_eq!(r[0]["file"], "board.spec.ts");
        assert_eq!(r[0]["duration"], "2.4s");
        assert_eq!(r[1]["result"], "fail");
        assert_eq!(r[2]["result"], "pass");
        assert_eq!(r[3]["result"], "fail");
    }

    #[test]
    fn finds_e2e_command() {
        let d = tempfile::tempdir().unwrap();
        assert!(e2e_command(d.path()).is_none());
        std::fs::write(d.path().join("package.json"), r#"{"scripts":{"test":"vitest","e2e":"playwright test"}}"#).unwrap();
        assert_eq!(e2e_command(d.path()).unwrap(), "npm run e2e");
        std::fs::write(d.path().join("buli.yaml"), "e2e:\n  command: pnpm e2e --grep @board\n").unwrap();
        assert_eq!(e2e_command(d.path()).unwrap(), "pnpm e2e --grep @board");
    }
}
