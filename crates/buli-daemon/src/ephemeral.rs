//! Ephemeral chats: a quick conversation with Claude that leaves nothing behind.
//!
//! One runs in an empty scratch folder, with no project, no CLAUDE.md, no memory, no MCP server
//! and nothing saved by Claude Code (`--no-session-persistence`); see `ensure_process`. Buli keeps
//! its transcript only while the dialog is open: closing it deletes the session, and whatever a
//! crash left behind goes when the daemon starts.

use crate::util::{new_id, new_uuid, now_ms, str_of};
use crate::Buli;
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::path::PathBuf;

/// What Claude is told instead of Buli's usual instructions.
pub const SYSTEM_PROMPT: &str = "This is an ephemeral chat in Buli, a desktop app: a quick conversation with no project, no files of the user's and no memory. \
     Nothing of it is kept once the user closes it. Answer directly, in the language of the user's messages.";

impl Buli {
    fn ephemeral_root(&self) -> PathBuf {
        self.data_dir.join("ephemeral")
    }

    /// A session row is needed to run a conversation; this one borrows a section of the space
    /// the user is in and stays out of every list (`surface = 'ephemeral'`).
    pub fn ephemeral_create(&self, p: &Value) -> Result<Value> {
        let space_id = str_of(p, "spaceId").ok_or_else(|| anyhow!("spaceId required"))?;
        let section = self
            .store
            .row("SELECT id FROM sections WHERE space_id = ? ORDER BY position, created_at LIMIT 1", &[json!(space_id)])?
            .ok_or_else(|| anyhow!("This space has no section"))?;
        let id = new_id("ses");
        let dir = self.ephemeral_root().join(&id);
        std::fs::create_dir_all(&dir)?;
        let now = now_ms();
        self.store.exec(
            "INSERT INTO sessions (id, section_id, title, status, provider_session_id, model, effort, fast, permission_mode, provisional, surface, cwd, created_at, updated_at) \
             VALUES (?, ?, 'Ephemeral chat', 'idle', ?, ?, ?, ?, ?, 0, 'ephemeral', ?, ?, ?)",
            &[
                json!(id),
                section["id"].clone(),
                json!(new_uuid()),
                json!(str_of(p, "model").unwrap_or("opus")),
                json!(str_of(p, "effort").unwrap_or("medium")),
                json!(p["fast"].as_bool().unwrap_or(false)),
                json!(self.checked_mode(str_of(p, "permissionMode"))?.unwrap_or_else(|| self.default_permission_mode())),
                json!(dir.to_string_lossy()),
                json!(now),
                json!(now),
            ],
        )?;
        self.changed();
        Ok(json!({ "id": id }))
    }

    /// The scratch folder of an ephemeral chat goes with it.
    pub(crate) fn ephemeral_forget(&self, s: &Value) {
        if s["surface"] != "ephemeral" {
            return;
        }
        if let Some(dir) = str_of(s, "cwd").map(PathBuf::from).filter(|d| d.starts_with(self.ephemeral_root())) {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// At startup: the chats a crash or a closed window left open. Their processes died with the
    /// previous daemon and their conversations cannot be resumed.
    pub(crate) fn ephemeral_purge(&self) {
        let _ = self.store.exec("DELETE FROM sessions WHERE surface = 'ephemeral'", &[]);
        let _ = std::fs::remove_dir_all(self.ephemeral_root());
    }
}
