//! Finding agent CLIs on this machine and checking they are usable.

use crate::util::{now_ms, str_of};
use crate::Buli;
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use std::path::PathBuf;
use tokio::process::Command;

pub const KNOWN: &[(&str, &str)] = &[("claude", "claude"), ("codex", "codex"), ("gemini", "gemini"), ("opencode", "opencode")];

fn extra_dirs() -> Vec<PathBuf> {
    let home = std::env::var("HOME").unwrap_or_default();
    ["/opt/homebrew/bin", "/usr/local/bin"]
        .iter()
        .map(PathBuf::from)
        .chain([".local/bin", ".npm-global/bin", ".bun/bin", ".cargo/bin", ".claude/local", ".volta/bin"].iter().map(|d| PathBuf::from(&home).join(d)))
        .collect()
}

/// PATH plus the usual install locations: apps started from Finder get a minimal PATH.
pub fn augmented_path() -> String {
    let mut parts: Vec<String> = std::env::var("PATH").unwrap_or_default().split(':').filter(|s| !s.is_empty()).map(|s| s.to_string()).collect();
    for d in extra_dirs() {
        let s = d.to_string_lossy().to_string();
        if !parts.contains(&s) {
            parts.push(s);
        }
    }
    parts.join(":")
}

pub fn find_bin(name: &str) -> Option<PathBuf> {
    augmented_path().split(':').map(|d| PathBuf::from(d).join(name)).find(|p| p.is_file())
}

impl Buli {
    /// The Claude binary to launch: test override, then the validated/custom path, then PATH.
    pub fn claude_bin(&self) -> Result<String> {
        if let Some(b) = &self.cfg.claude_bin {
            return Ok(b.clone());
        }
        if let Some(r) = self.store.row("SELECT bin_path FROM agents WHERE id = 'claude'", &[])? {
            if let Some(p) = str_of(&r, "binPath") {
                if std::path::Path::new(p).is_file() {
                    return Ok(p.to_string());
                }
            }
        }
        find_bin("claude").map(|p| p.to_string_lossy().to_string()).ok_or_else(|| anyhow!("Claude Code is not installed. Install it, then run Detect in Settings › Agents."))
    }

    fn save_agent(&self, id: &str, fields: &Value) -> Result<Value> {
        self.store.exec(
            "INSERT INTO agents (id, bin_path, version, status, account, plan, error, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(id) DO UPDATE SET bin_path = excluded.bin_path, version = excluded.version, status = excluded.status, \
             account = excluded.account, plan = excluded.plan, error = excluded.error, checked_at = excluded.checked_at",
            &[
                json!(id),
                fields["binPath"].clone(),
                fields["version"].clone(),
                fields["status"].clone(),
                fields["account"].clone(),
                fields["plan"].clone(),
                fields["error"].clone(),
                json!(now_ms()),
            ],
        )?;
        self.changed();
        Ok(fields.clone())
    }

    pub async fn agent_detect(&self, id: &str, custom_path: Option<&str>) -> Result<Value> {
        let bin_name = KNOWN.iter().find(|(k, _)| *k == id).map(|(_, b)| *b).ok_or_else(|| anyhow!("Unknown agent"))?;
        let path = match custom_path {
            Some(p) => {
                let p = crate::util::expand_home(p.trim());
                if !p.is_file() {
                    bail!("No file at {}", p.display());
                }
                Some(p)
            }
            None if id == "claude" && self.cfg.claude_bin.is_some() => self.cfg.claude_bin.as_ref().map(PathBuf::from),
            None => find_bin(bin_name),
        };
        let Some(path) = path else {
            return self.save_agent(id, &json!({ "status": "not-found" }));
        };
        let out = Command::new(&path).arg("--version").env("PATH", augmented_path()).output().await;
        let version = match out {
            Ok(o) if o.status.success() => {
                let s = String::from_utf8_lossy(&o.stdout);
                s.split_whitespace().find(|w| w.chars().next().is_some_and(|c| c.is_ascii_digit())).unwrap_or(s.trim()).to_string()
            }
            _ if custom_path.is_some() => bail!("{} did not answer `--version`", path.display()),
            _ => String::new(),
        };
        self.save_agent(id, &json!({ "status": "found", "binPath": path.to_string_lossy(), "version": version }))
    }

    /// Dry check that the CLI is signed in. For Claude this is `claude auth status` (JSON).
    pub async fn agent_validate(&self, id: &str) -> Result<Value> {
        let cur = self.store.row("SELECT bin_path, version FROM agents WHERE id = ?", &[json!(id)])?.ok_or_else(|| anyhow!("Detect the agent first"))?;
        let path = str_of(&cur, "binPath").ok_or_else(|| anyhow!("Detect the agent first"))?.to_string();
        let base = json!({ "binPath": path, "version": cur["version"] });
        let with = |extra: Value| {
            let mut v = base.clone();
            for (k, x) in extra.as_object().unwrap() {
                v[k] = x.clone();
            }
            v
        };
        if id != "claude" {
            return self.save_agent(id, &with(json!({ "status": "error", "error": "Buli can only drive Claude Code for now. This CLI is detected but not used." })));
        }
        let out = Command::new(&path).args(["auth", "status"]).env("PATH", augmented_path()).output().await?;
        let parsed: Option<Value> = serde_json::from_slice(&out.stdout).ok();
        let fields = match parsed {
            Some(v) if v["loggedIn"] == true => {
                let plan = str_of(&v, "subscriptionType").unwrap_or("API").to_string();
                let plan = plan[..1].to_uppercase() + &plan[1..];
                let account = match str_of(&v, "authMethod") {
                    Some("claude.ai") => "Claude account",
                    Some(_) => "API key",
                    None => "Signed in",
                };
                with(json!({ "status": "ready", "account": account, "plan": plan }))
            }
            Some(_) => with(json!({ "status": "error", "error": "Not signed in — run `claude` in a terminal and sign in, then validate again." })),
            None => with(json!({ "status": "error", "error": "Could not read `claude auth status`. Update Claude Code, then validate again." })),
        };
        let ready = fields["status"] == "ready";
        let saved = self.save_agent(id, &fields)?;
        if ready && self.store.setting("default_agent").is_none() {
            self.store.set_setting("default_agent", &json!(id))?;
            self.changed();
        }
        Ok(saved)
    }
}
