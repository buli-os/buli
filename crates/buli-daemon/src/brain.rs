//! A project's brain: a few Markdown files the sessions read, kept by a curator after them.
//!
//! The brain lives in `<data_dir>/brains/<project_id>/`, outside any repository (a project may have
//! several, or none), as a local git repository: every change is a commit, so it can be shown as a
//! diff and reverted. `BRAIN.md` is the entry file, put in every session's system prompt; the other
//! files (`decisions.md`, `topics/*.md`) are read on demand.
//!
//! Sessions only read it. After a conversation has gone quiet for a few minutes (or when it is
//! archived or closed), a curator — `claude -p` with file tools, confined to the brain's folder —
//! reads what was said since its last pass and decides whether anything durable is worth keeping.
//! When it changed something, the session gets a `brain` journal entry the user can open, revert,
//! edit or complete.

use crate::api::need;
use crate::util::{new_id, now_ms, str_of, truncate};
use crate::{git, Core, Buli};
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

/// Characters of BRAIN.md put in a session's system prompt; the curator keeps it well under this.
const ENTRY_BUDGET: usize = 12_000;
/// Characters of conversation the curator reads at most (the end is kept).
const TRANSCRIPT_BUDGET: usize = 60_000;
const DEFAULT_DELAY_MIN: i64 = 3;
const CURATOR_TOOLS: &str = "Read,Edit,Write,Glob,Grep";
const CURATOR_SECS: u64 = 600;

const CURATOR: &str = "You are the keeper of a project's brain in Buli, a desktop app where the user works with Claude in sessions. \
The brain is the folder you are in: a few Markdown files that every new session of this project reads, so that Claude knows the project, \
the user's preferences and the decisions already taken without being told again.

Layout:
- BRAIN.md — the entry file, put in full in every session. What the project is, who it is for, how the user wants to work, conventions, \
and an index of the other files with one line each. Keep it under ~150 lines.
- decisions.md — one entry per decision: `- YYYY-MM-DD · decision — why`. When a decision replaces an older one, change the older entry to \
`- ~~old decision~~ → superseded YYYY-MM-DD by …` instead of keeping both as true.
- topics/<slug>.md — one file per domain (a feature, the pricing, the release process, the design system…) with its current state, \
read on demand. Create one only when a domain has more than a few lines to say.

Rules:
- Most conversations change nothing durable. If nothing in it would help a future session, change no file. That is the normal outcome.
- Keep what lasts: facts about the project and its users, the user's preferences and ways of working, decisions with their reason, \
current state of things that are not visible in the code. Anything the user explicitly asks to remember is always kept.
- Do not keep what is found elsewhere: code, file layout, git history, the content of tickets or of the sessions themselves. \
Point to it if useful (\"the pricing lives in src/billing/plans.ts\").
- Never copy secrets, keys, tokens, passwords or personal data of third parties.
- One fact in one place. Before adding, search the folder (Grep) and update the line that exists instead of adding another. \
When something changed, replace the old value: the brain describes the present, decisions.md keeps the history.
- Be terse: short lines, no filler, no restating the conversation, no dates except on decisions.
- Write in the language the user writes in.
- Only touch files in this folder, and only Markdown files.

When done, end your reply with exactly one line: `SUMMARY: <what changed, in one short sentence in the user's language>` \
or `SUMMARY: none` when you changed nothing.";

/// Removes the project from the busy set when a curator pass ends, whatever the outcome.
struct Busy<'a>(&'a Buli, String);

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.brain_busy.lock().remove(&self.1);
    }
}

impl Buli {
    pub fn brain_dir(&self, project_id: &str) -> PathBuf {
        self.data_dir.join("brains").join(project_id)
    }

    /// `{ mode: "auto" | "manual" | "off", delayMin }`.
    pub fn brain_config(&self, project_id: &str) -> Value {
        let raw = self.store.row("SELECT brain_json FROM projects WHERE id = ?", &[json!(project_id)]).ok().flatten().map(|r| r["brain"].clone()).unwrap_or(Value::Null);
        json!({
            "mode": raw["mode"].as_str().filter(|m| ["auto", "manual", "off"].contains(m)).unwrap_or("auto"),
            "delayMin": raw["delayMin"].as_i64().filter(|n| (1..=120).contains(n)).unwrap_or(DEFAULT_DELAY_MIN),
        })
    }

    fn brain_mode(&self, project_id: &str) -> String {
        self.brain_config(project_id)["mode"].as_str().unwrap_or("auto").to_string()
    }

    /// Sessions that read and feed the brain: the user's own conversations.
    fn brain_applies(s: &Value) -> bool {
        s["surface"].is_null()
    }

    /// Create the folder and its repository with a first BRAIN.md, once.
    pub async fn brain_ensure(&self, project_id: &str) -> Result<PathBuf> {
        let dir = self.brain_dir(project_id);
        std::fs::create_dir_all(&dir)?;
        if !dir.join(".git").exists() {
            git::git(&dir, &["init", "-q"]).await?;
            let name = self.store.row("SELECT name FROM projects WHERE id = ?", &[json!(project_id)])?.and_then(|r| str_of(&r, "name").map(String::from)).unwrap_or_else(|| "Project".into());
            if !dir.join("BRAIN.md").exists() {
                std::fs::write(
                    dir.join("BRAIN.md"),
                    format!("# {name}\n\n## What it is\n\n## How we work\n\n## Files\n\n- decisions.md — decisions taken, with their reason\n"),
                )?;
            }
            if !dir.join("decisions.md").exists() {
                std::fs::write(dir.join("decisions.md"), "# Decisions\n\n")?;
            }
            commit(&dir, "Brain created").await?;
        }
        Ok(dir)
    }

    /// What a session's system prompt gets, and the folder it may read. None when the brain is off.
    pub fn brain_prompt(&self, s: &Value) -> Option<(String, PathBuf)> {
        if !Self::brain_applies(s) {
            return None;
        }
        let pid = str_of(s, "projectId")?;
        if self.brain_mode(pid) == "off" {
            return None;
        }
        let dir = self.brain_dir(pid);
        let entry = std::fs::read_to_string(dir.join("BRAIN.md")).unwrap_or_default();
        let entry = if entry.trim().is_empty() { "(empty for now)".to_string() } else { truncate(entry.trim(), ENTRY_BUDGET) };
        Some((
            format!(
                "\n\n## Project brain\n\nBuli keeps a brain for this project in {}: Markdown notes on what the project is, how the user works, \
                 and the decisions already taken with their reason. Its entry file, BRAIN.md, is below. The other files there \
                 (decisions.md, topics/*.md) are read on demand: when the task touches one of them, read it first, and search the folder \
                 when you need a fact or a past decision. Trust the brain over your assumptions, and the code over the brain when they disagree. \
                 Do not edit these files: Buli updates the brain itself after the conversation, and anything the user asks you to remember \
                 will be kept.\n\n<brain>\n{entry}\n</brain>",
                dir.display()
            ),
            dir,
        ))
    }

    // ------------------------------------------------------------------ scheduling

    /// After a turn: run the curator once the conversation has been quiet for the project's delay.
    pub fn brain_schedule(&self, session_id: &str, delay_ms: Option<i64>) {
        let Ok(s) = self.session(session_id) else { return };
        let Some(pid) = str_of(&s, "projectId") else { return };
        if !Self::brain_applies(&s) || self.brain_mode(pid) != "auto" {
            return;
        }
        let delay = delay_ms.unwrap_or_else(|| self.brain_config(pid)["delayMin"].as_i64().unwrap_or(DEFAULT_DELAY_MIN) * 60_000);
        let _ = self.store.exec("UPDATE sessions SET brain_due_at = ? WHERE id = ?", &[json!(now_ms() + delay), json!(session_id)]);
    }

    /// A new message: the conversation goes on, the pass waits for its next pause.
    pub fn brain_postpone(&self, session_id: &str) {
        let _ = self.store.exec("UPDATE sessions SET brain_due_at = NULL WHERE id = ?", &[json!(session_id)]);
    }

    /// Every few seconds: start the passes that are due, one at a time per project.
    pub fn brain_tick(self: &Arc<Self>) {
        let Ok(due) = self.store.rows(
            "SELECT s.id, sp.project_id FROM sessions s JOIN sections c ON c.id = s.section_id JOIN spaces sp ON sp.id = c.space_id \
             WHERE s.brain_due_at IS NOT NULL AND s.brain_due_at <= ? ORDER BY s.brain_due_at",
            &[json!(now_ms())],
        ) else {
            return;
        };
        // The passes started here have not claimed their project yet: one per project per tick.
        let mut started = std::collections::HashSet::new();
        for r in due {
            let (Some(sid), Some(pid)) = (str_of(&r, "id"), str_of(&r, "projectId")) else { continue };
            let running = self.store.scalar_i64("SELECT COUNT(*) FROM turns WHERE session_id = ? AND status = 'running'", &[json!(sid)]).unwrap_or(0) > 0;
            if running || self.brain_busy.lock().contains(pid) || !started.insert(pid.to_string()) {
                continue;
            }
            self.brain_postpone(sid);
            let (buli, sid) = (self.clone(), sid.to_string());
            tokio::spawn(async move {
                if let Err(e) = buli.brain_curate(&sid).await {
                    if e.to_string().contains("being updated") {
                        buli.brain_schedule(&sid, Some(30_000));
                    } else {
                        eprintln!("brain: {sid}: {e}");
                    }
                }
            });
        }
    }

    fn brain_claim(&self, project_id: &str) -> Result<Busy<'_>> {
        if !self.brain_busy.lock().insert(project_id.to_string()) {
            bail!("The brain is being updated. Try again in a moment.");
        }
        Ok(Busy(self, project_id.to_string()))
    }

    // ------------------------------------------------------------------ curator

    /// Read what the session said since the last pass and let the curator update the brain.
    /// Returns the update when something changed.
    pub async fn brain_curate(self: &Arc<Self>, session_id: &str) -> Result<Option<Value>> {
        let s = self.session(session_id)?;
        let pid = str_of(&s, "projectId").ok_or_else(|| anyhow!("Session has no project"))?.to_string();
        if !Self::brain_applies(&s) || self.brain_mode(&pid) == "off" {
            return Ok(None);
        }
        let _busy = self.brain_claim(&pid)?;
        let from = self.store.scalar_i64("SELECT brain_seq FROM sessions WHERE id = ?", &[json!(session_id)])?;
        let rows = self.journal_list(session_id, from)?;
        let Some(upto) = rows.last().and_then(|r| r["seq"].as_i64()) else { return Ok(None) };
        let said = conversation(&rows);
        let mark = |buli: &Buli| buli.store.exec("UPDATE sessions SET brain_seq = MAX(brain_seq, ?) WHERE id = ?", &[json!(upto), json!(session_id)]);
        if !said.user_spoke {
            mark(self)?;
            return Ok(None);
        }
        let dir = self.brain_ensure(&pid).await?;
        let where_ = [str_of(&s, "spaceName"), str_of(&s, "sectionTitle")].into_iter().flatten().collect::<Vec<_>>().join(" › ");
        let prompt = format!(
            "Today is {}. The conversation below happened in the session “{}” ({}). \
             Read the brain, decide whether this conversation teaches anything durable about the project or the user, and update the files if so.\n\n\
             <conversation>\n{}\n</conversation>",
            chrono::Local::now().format("%Y-%m-%d"),
            s["title"].as_str().unwrap_or("Untitled"),
            where_,
            said.text
        );
        let (reply, cost) = self.brain_agent(&dir, &prompt).await?;
        let update = self.brain_record(&pid, Some(session_id), "session", &summary_of(&reply), cost).await?;
        mark(self)?;
        if let Some(u) = &update {
            self.brain_announce(session_id, u)?;
        }
        Ok(update)
    }

    /// The user adds to an update from its chip: the curator applies it as a new change.
    pub async fn brain_complete(self: &Arc<Self>, update_id: &str, text: &str) -> Result<Option<Value>> {
        let u = self.brain_update(update_id)?;
        let pid = str_of(&u, "projectId").unwrap_or_default().to_string();
        let _busy = self.brain_claim(&pid)?;
        let dir = self.brain_ensure(&pid).await?;
        let diff = git::git(&dir, &["show", "--format=", u["commitSha"].as_str().unwrap_or("HEAD")]).await.unwrap_or_default();
        let prompt = format!(
            "Today is {}. The user reviewed this recent change to the brain (“{}”):\n\n```diff\n{}\n```\n\n\
             and asks for the following. Apply it, following the rules; it always deserves a change.\n\n<request>\n{}\n</request>",
            chrono::Local::now().format("%Y-%m-%d"),
            u["summary"].as_str().unwrap_or(""),
            truncate(&diff, 20_000),
            text.trim()
        );
        let (reply, cost) = self.brain_agent(&dir, &prompt).await?;
        let sid = str_of(&u, "sessionId").map(String::from);
        let update = self.brain_record(&pid, sid.as_deref(), "complete", &summary_of(&reply), cost).await?;
        if let (Some(n), Some(sid)) = (&update, &sid) {
            self.brain_announce(sid, n)?;
        }
        Ok(update)
    }

    /// Dedupe, compact and reorganise the whole brain.
    pub async fn brain_cleanup(self: &Arc<Self>, project_id: &str) -> Result<Option<Value>> {
        let _busy = self.brain_claim(project_id)?;
        let dir = self.brain_ensure(project_id).await?;
        let prompt = format!(
            "Today is {}. Clean up the brain: read every file, merge duplicates, remove what is stale or found elsewhere, \
             move long sections of BRAIN.md into topics/, keep BRAIN.md's index of files accurate. Do not invent anything and do not drop \
             a decision or a preference the user stated.",
            chrono::Local::now().format("%Y-%m-%d")
        );
        let (reply, cost) = self.brain_agent(&dir, &prompt).await?;
        self.brain_record(project_id, None, "cleanup", &summary_of(&reply), cost).await
    }

    /// `claude -p` in the brain's folder with file tools only. Returns the reply and its cost.
    async fn brain_agent(&self, dir: &Path, prompt: &str) -> Result<(String, f64)> {
        let bin = self.claude_bin()?;
        let mut child = Command::new(&bin)
            .args(["-p", "--model", "sonnet", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config"])
            .args(["--tools", CURATOR_TOOLS, "--allowedTools", CURATOR_TOOLS, "--permission-mode", "acceptEdits"])
            .args(["--system-prompt", CURATOR])
            .current_dir(dir)
            .env("PATH", crate::agents_detect::augmented_path())
            .env("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| anyhow!("Could not start Claude Code: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(prompt.as_bytes()).await.ok();
        }
        let out = tokio::time::timeout(Duration::from_secs(CURATOR_SECS), child.wait_with_output()).await.map_err(|_| anyhow!("The brain update took too long"))??;
        let v: Value = serde_json::from_str(String::from_utf8_lossy(&out.stdout).trim()).unwrap_or(Value::Null);
        if v.is_null() || v["is_error"] == true {
            let err = v["result"].as_str().map(String::from).unwrap_or_else(|| String::from_utf8_lossy(&out.stderr).trim().lines().last().unwrap_or("").to_string());
            bail!("{}", if err.is_empty() { "Claude could not update the brain".to_string() } else { err });
        }
        Ok((v["result"].as_str().unwrap_or("").to_string(), v["total_cost_usd"].as_f64().unwrap_or(0.0)))
    }

    /// Commit what changed in the folder and keep a row for it. None when nothing changed.
    async fn brain_record(&self, project_id: &str, session_id: Option<&str>, source: &str, summary: &str, cost: f64) -> Result<Option<Value>> {
        let dir = self.brain_dir(project_id);
        let summary = if summary.trim().is_empty() || summary.trim().eq_ignore_ascii_case("none") { "Brain updated".to_string() } else { truncate(summary.trim(), 200) };
        git::git(&dir, &["add", "-A"]).await?;
        if git::git(&dir, &["diff", "--cached", "--quiet"]).await.is_ok() {
            return Ok(None);
        }
        let files: Vec<Value> = git::git(&dir, &["diff", "--cached", "--numstat"])
            .await?
            .lines()
            .filter_map(|l| {
                let mut p = l.split('\t');
                let (a, d, path) = (p.next()?, p.next()?, p.next()?);
                Some(json!({ "path": path, "add": a.parse::<i64>().unwrap_or(0), "del": d.parse::<i64>().unwrap_or(0) }))
            })
            .collect();
        commit(&dir, &summary).await?;
        let sha = git::git(&dir, &["rev-parse", "HEAD"]).await?.trim().to_string();
        let id = new_id("brn");
        self.store.exec(
            "INSERT INTO brain_updates (id, project_id, session_id, source, commit_sha, summary, files_json, status, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?)",
            &[json!(id), json!(project_id), json!(session_id), json!(source), json!(sha), json!(summary), json!(Value::from(files).to_string()), json!(cost), json!(now_ms())],
        )?;
        self.changed();
        Ok(Some(self.brain_update(&id)?))
    }

    /// The chip at the end of the session's conversation.
    fn brain_announce(&self, session_id: &str, u: &Value) -> Result<()> {
        let id = u["id"].as_str().unwrap_or_default();
        if let Some(row) = self.journal_append(session_id, "brain", json!({ "updateId": id, "projectId": u["projectId"], "summary": u["summary"], "files": u["files"], "status": "applied", "source": u["source"] }), None, None)? {
            self.store.exec("UPDATE brain_updates SET journal_seq = ? WHERE id = ?", &[row["seq"].clone(), json!(id)])?;
        }
        Ok(())
    }

    pub fn brain_update(&self, id: &str) -> Result<Value> {
        self.store.row("SELECT * FROM brain_updates WHERE id = ?", &[json!(id)])?.ok_or_else(|| anyhow!("Brain update not found"))
    }

    // ------------------------------------------------------------------ by hand

    pub async fn brain_revert(&self, id: &str) -> Result<()> {
        let u = self.brain_update(id)?;
        if u["status"] == "reverted" {
            return Ok(());
        }
        let pid = str_of(&u, "projectId").unwrap_or_default().to_string();
        let _busy = self.brain_claim(&pid)?;
        let dir = self.brain_dir(&pid);
        let sha = u["commitSha"].as_str().unwrap_or_default();
        if let Err(e) = git::git(&dir, &["-c", "user.name=Buli", "-c", "user.email=brain@buli.local", "revert", "--no-edit", sha]).await {
            let _ = git::git(&dir, &["revert", "--abort"]).await;
            bail!("A later change touched the same lines, so this one cannot be undone on its own. Edit the file instead. ({})", truncate(&e.to_string(), 120));
        }
        self.brain_set_status(&u, "reverted")?;
        Ok(())
    }

    fn brain_set_status(&self, u: &Value, status: &str) -> Result<()> {
        let id = u["id"].as_str().unwrap_or_default();
        self.store.exec("UPDATE brain_updates SET status = ? WHERE id = ?", &[json!(status), json!(id)])?;
        if let (Some(sid), Some(seq)) = (str_of(u, "sessionId"), u["journalSeq"].as_i64()) {
            self.patch_journal(sid, Some(seq), json!({ "status": status }))?;
        }
        self.changed();
        Ok(())
    }

    pub async fn brain_get(&self, project_id: &str) -> Result<Value> {
        let dir = self.brain_ensure(project_id).await?;
        let mut files = Vec::new();
        collect_md(&dir, &dir, &mut files);
        files.sort_by_key(|f: &Value| {
            let p = f["path"].as_str().unwrap_or("").to_string();
            (if p == "BRAIN.md" { 0 } else if p == "decisions.md" { 1 } else { 2 }, p)
        });
        Ok(json!({ "dir": dir, "config": self.brain_config(project_id), "files": files }))
    }

    /// Save a file from the editor in Settings (an empty `content` with `delete` removes it).
    pub async fn brain_write(&self, project_id: &str, path: &str, content: Option<&str>, from_update: Option<&str>) -> Result<Option<Value>> {
        let rel = safe_path(path)?;
        let _busy = self.brain_claim(project_id)?;
        let dir = self.brain_ensure(project_id).await?;
        let abs = dir.join(&rel);
        let summary = match content {
            Some(c) => {
                if let Some(parent) = abs.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let existed = abs.exists();
                std::fs::write(&abs, c)?;
                if existed { format!("Edited {rel}") } else { format!("Added {rel}") }
            }
            None => {
                if rel == "BRAIN.md" {
                    bail!("BRAIN.md is the entry file and cannot be deleted");
                }
                std::fs::remove_file(&abs).map_err(|_| anyhow!("{rel} does not exist"))?;
                format!("Deleted {rel}")
            }
        };
        let u = self.brain_record(project_id, None, "user", &summary, 0.0).await?;
        if let Some(prev) = from_update.map(|id| self.brain_update(id)).transpose()? {
            if u.is_some() && prev["status"] == "applied" {
                self.brain_set_status(&prev, "amended")?;
            }
        }
        Ok(u)
    }

    pub async fn brain_diff(&self, id: &str) -> Result<Value> {
        let u = self.brain_update(id)?;
        let dir = self.brain_dir(u["projectId"].as_str().unwrap_or_default());
        let raw = git::git(&dir, &["show", "--format=", "--no-color", u["commitSha"].as_str().unwrap_or_default()]).await?;
        let files: Vec<Value> = raw
            .split("diff --git ")
            .filter(|c| !c.trim().is_empty())
            .map(|chunk| {
                let path = chunk.lines().next().and_then(|l| l.split(" b/").last()).unwrap_or("").to_string();
                json!({ "path": path, "lines": git::parse_diff(chunk) })
            })
            .collect();
        Ok(json!({ "update": u, "files": files }))
    }

    pub fn brain_updates(&self, project_id: &str) -> Result<Vec<Value>> {
        self.store.rows(
            "SELECT b.*, s.title AS session_title FROM brain_updates b LEFT JOIN sessions s ON s.id = b.session_id WHERE b.project_id = ? ORDER BY b.created_at DESC LIMIT 200",
            &[json!(project_id)],
        )
    }

    pub fn brain_forget(&self, project_id: &str) {
        let _ = std::fs::remove_dir_all(self.brain_dir(project_id));
    }
}

pub async fn rpc(buli: &Core, method: &str, p: &Value) -> Result<Value> {
    Ok(match method {
        "brain.get" => buli.brain_get(need(p, "projectId")?).await?,
        "brain.config" => {
            let pid = need(p, "projectId")?;
            let mut c = buli.brain_config(pid);
            if let Some(m) = str_of(p, "mode") {
                if !["auto", "manual", "off"].contains(&m) {
                    bail!("Unknown brain mode: {m}");
                }
                c["mode"] = json!(m);
            }
            if let Some(n) = p["delayMin"].as_i64() {
                c["delayMin"] = json!(n.clamp(1, 120));
            }
            buli.store.exec("UPDATE projects SET brain_json = ? WHERE id = ?", &[json!(c.to_string()), json!(pid)])?;
            buli.changed();
            c
        }
        "brain.write" => json!(buli.brain_write(need(p, "projectId")?, need(p, "path")?, Some(p["content"].as_str().unwrap_or("")), str_of(p, "updateId")).await?),
        "brain.delete" => json!(buli.brain_write(need(p, "projectId")?, need(p, "path")?, None, None).await?),
        "brain.updates" => json!(buli.brain_updates(need(p, "projectId")?)?),
        "brain.diff" => buli.brain_diff(need(p, "id")?).await?,
        "brain.revert" => {
            buli.brain_revert(need(p, "id")?).await?;
            json!({})
        }
        // The curator can take a minute: these answer at once and tell the user when done.
        "brain.complete" => {
            let (id, text) = (need(p, "id")?.to_string(), need(p, "text")?.to_string());
            let pid = buli.brain_update(&id)?["projectId"].as_str().unwrap_or_default().to_string();
            ensure_free(buli, &pid)?;
            let buli = buli.clone();
            tokio::spawn(async move {
                match buli.brain_complete(&id, &text).await {
                    Ok(Some(_)) => buli.toast("Brain updated"),
                    Ok(None) => buli.toast("The brain did not need a change"),
                    Err(e) => buli.toast(&format!("Brain: {e}")),
                }
            });
            json!({})
        }
        "brain.run" => {
            let sid = need(p, "sessionId")?.to_string();
            let s = buli.session(&sid)?;
            ensure_free(buli, s["projectId"].as_str().unwrap_or_default())?;
            buli.brain_postpone(&sid);
            let buli = buli.clone();
            tokio::spawn(async move {
                match buli.brain_curate(&sid).await {
                    Ok(Some(_)) => buli.toast("Brain updated"),
                    Ok(None) => buli.toast("Nothing new for the brain"),
                    Err(e) => buli.toast(&format!("Brain: {e}")),
                }
            });
            json!({})
        }
        "brain.cleanup" => {
            let pid = need(p, "projectId")?.to_string();
            ensure_free(buli, &pid)?;
            let buli = buli.clone();
            tokio::spawn(async move {
                match buli.brain_cleanup(&pid).await {
                    Ok(Some(_)) => buli.toast("Brain cleaned up"),
                    Ok(None) => buli.toast("The brain was already tidy"),
                    Err(e) => buli.toast(&format!("Brain: {e}")),
                }
            });
            json!({})
        }
        _ => bail!("Unknown method: {method}"),
    })
}

fn ensure_free(buli: &Buli, project_id: &str) -> Result<()> {
    if buli.brain_busy.lock().contains(project_id) {
        bail!("The brain is being updated. Try again in a moment.");
    }
    Ok(())
}

async fn commit(dir: &Path, message: &str) -> Result<()> {
    git::git(dir, &["add", "-A"]).await?;
    git::git(dir, &["-c", "user.name=Buli", "-c", "user.email=brain@buli.local", "commit", "-q", "--allow-empty", "-m", message]).await?;
    Ok(())
}

/// A relative Markdown path inside the brain, without `..` or hidden parts.
fn safe_path(path: &str) -> Result<String> {
    let p = path.trim().trim_start_matches("./");
    let ok = !p.is_empty()
        && p.ends_with(".md")
        && !p.starts_with('/')
        && p.split('/').all(|part| !part.is_empty() && !part.starts_with('.'));
    if !ok {
        bail!("A brain file is a Markdown file inside the brain, like topics/pricing.md");
    }
    Ok(p.to_string())
}

fn collect_md(root: &Path, dir: &Path, out: &mut Vec<Value>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let path = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            collect_md(root, &path, out);
        } else if name.ends_with(".md") {
            let rel = path.strip_prefix(root).map(|p| p.to_string_lossy().to_string()).unwrap_or(name);
            out.push(json!({ "path": rel, "content": std::fs::read_to_string(&path).unwrap_or_default() }));
        }
    }
}

struct Said {
    text: String,
    user_spoke: bool,
}

/// What the user and Claude said, with the tools used summed up and their output left out.
fn conversation(rows: &[Value]) -> Said {
    let mut parts: Vec<String> = Vec::new();
    let mut tools: Vec<String> = Vec::new();
    let mut user_spoke = false;
    let flush = |tools: &mut Vec<String>, parts: &mut Vec<String>| {
        if !tools.is_empty() {
            parts.push(format!("(Claude used: {})", tools.join(", ")));
            tools.clear();
        }
    };
    for r in rows {
        let p = &r["payload"];
        match r["kind"].as_str().unwrap_or("") {
            "user" if p["hidden"] != true => {
                if let Some(t) = str_of(p, "text").filter(|t| !t.trim().is_empty()) {
                    flush(&mut tools, &mut parts);
                    user_spoke = true;
                    parts.push(format!("User: {}", truncate(t.trim(), 6_000)));
                }
            }
            "text" => {
                if let Some(t) = str_of(p, "text").filter(|t| !t.trim().is_empty()) {
                    flush(&mut tools, &mut parts);
                    parts.push(format!("Claude: {}", truncate(t.trim(), 4_000)));
                }
            }
            "tool_use" => {
                let name = p["name"].as_str().unwrap_or("tool").trim_start_matches("mcp__buli__").to_string();
                let arg = ["file_path", "path", "pattern", "command"].iter().find_map(|k| str_of(&p["input"], k)).map(|a| format!(" {}", truncate(a, 80))).unwrap_or_default();
                tools.push(format!("{name}{arg}"));
            }
            "artifact" => {
                flush(&mut tools, &mut parts);
                parts.push(format!("[Saved {}: {}]\n{}", p["kind"].as_str().unwrap_or("document"), p["title"].as_str().unwrap_or(""), truncate(p["text"].as_str().unwrap_or(""), 4_000)));
            }
            "question" => {
                flush(&mut tools, &mut parts);
                parts.push(format!("Claude asked: {}", truncate(p["text"].as_str().unwrap_or(""), 2_000)));
                if !p["answer"].is_null() {
                    user_spoke = true;
                    let a = p["answer"].as_str().map(String::from).unwrap_or_else(|| p["answer"].to_string());
                    parts.push(format!("User answered: {}", truncate(&a, 2_000)));
                }
            }
            _ => {}
        }
    }
    flush(&mut tools, &mut parts);
    let mut text = parts.join("\n\n");
    if text.len() > TRANSCRIPT_BUDGET {
        let cut = text.char_indices().map(|(i, _)| i).find(|&i| i >= text.len() - TRANSCRIPT_BUDGET).unwrap_or(0);
        text = format!("(earlier part left out)\n\n{}", &text[cut..]);
    }
    Said { text, user_spoke }
}

/// The curator's `SUMMARY:` line.
fn summary_of(reply: &str) -> String {
    reply.lines().rev().find_map(|l| l.trim().strip_prefix("SUMMARY:").map(|s| s.trim().to_string())).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_stay_inside() {
        assert_eq!(safe_path("topics/pricing.md").unwrap(), "topics/pricing.md");
        assert!(safe_path("../x.md").is_err());
        assert!(safe_path("/etc/x.md").is_err());
        assert!(safe_path(".git/config.md").is_err());
        assert!(safe_path("notes.txt").is_err());
    }

    #[test]
    fn summary_line() {
        assert_eq!(summary_of("Did things.\nSUMMARY: Added the pricing decision"), "Added the pricing decision");
        assert_eq!(summary_of("nothing"), "");
    }

    #[test]
    fn conversation_skips_hidden_and_tool_output() {
        let rows = vec![
            json!({ "kind": "user", "payload": { "text": "reminder", "hidden": true } }),
            json!({ "kind": "user", "payload": { "text": "Use pnpm, never npm" } }),
            json!({ "kind": "tool_use", "payload": { "name": "Bash", "input": { "command": "pnpm i" } } }),
            json!({ "kind": "tool_result", "payload": { "text": "lots of output" } }),
            json!({ "kind": "text", "payload": { "text": "Done." } }),
        ];
        let s = conversation(&rows);
        assert!(s.user_spoke);
        assert!(!s.text.contains("reminder") && !s.text.contains("lots of output"));
        assert!(s.text.contains("(Claude used: Bash pnpm i)"));
    }
}
