//! Follow-up conversations after Summary, and naming sessions created without a title.
//!
//! A session has one phased conversation and, once it reaches Summary, any number of follow-up
//! threads on the same worktree. Only one conversation is *active* at a time (one agent process
//! per session, one worktree): `sessions.active_thread` says which, NULL being the phased one.

use crate::util::{new_id, new_uuid, now_ms, slug, str_of, truncate};
use crate::{git, Buli};
use anyhow::{bail, Result};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

/// Branch given to a worktree session created without a title, renamed once it is named.
pub fn provisional_branch(prefix: &str, id6: &str) -> String {
    format!("{prefix}/session-{id6}")
}

fn is_provisional_branch(branch: &str, session_id: &str) -> bool {
    let id6 = &session_id[session_id.len().saturating_sub(6)..];
    branch.ends_with(&format!("/session-{id6}"))
}

/// A short title from the user's first message: one line, no `@paths`, at most 60 chars cut on a word.
pub fn fallback_title(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    let words: Vec<&str> = line.split_whitespace().filter(|w| !w.starts_with('@')).collect();
    let mut out = String::new();
    for w in words {
        let next = if out.is_empty() { w.to_string() } else { format!("{out} {w}") };
        if next.chars().count() > 60 {
            if out.is_empty() {
                out = truncate(w, 60);
            }
            break;
        }
        out = next;
    }
    out.trim_end_matches([',', ';', ':', '.', '-']).to_string()
}

impl Buli {
    pub fn thread_create(&self, session_id: &str) -> Result<Value> {
        let s = self.session(session_id)?;
        if s["spaceKind"] != "dev" {
            bail!("Follow-ups are for Development sessions.");
        }
        if s["phase"] != "summary" {
            bail!("Follow-ups open once the session reaches Summary.");
        }
        if !s["worktreeRemovedAt"].is_null() {
            bail!("The worktree was removed — this session is read-only.");
        }
        let n = self.store.scalar_i64("SELECT COALESCE(MAX(n), 0) + 1 FROM threads WHERE session_id = ?", &[json!(session_id)])?;
        let id = new_id("thr");
        self.store.exec(
            "INSERT INTO threads (id, session_id, n, provider_session_id, created_at) VALUES (?, ?, ?, ?, ?)",
            &[json!(id), json!(session_id), json!(n), json!(new_uuid()), json!(now_ms())],
        )?;
        self.changed();
        Ok(json!({ "id": id, "n": n }))
    }

    pub fn thread_list(&self, session_id: &str) -> Result<Vec<Value>> {
        self.store.rows(
            "SELECT t.id, t.n, t.title, t.created_at, \
             (SELECT COUNT(*) FROM turns u WHERE u.session_id = t.session_id AND u.thread = t.id AND u.status = 'running') > 0 AS running, \
             (SELECT MAX(j.ts) FROM journal j WHERE j.session_id = t.session_id AND j.thread = t.id) AS last_at \
             FROM threads t WHERE t.session_id = ? ORDER BY t.n",
            &[json!(session_id)],
        )
    }

    pub fn thread_rename(&self, id: &str, title: &str) -> Result<()> {
        let title = title.trim();
        self.store.exec("UPDATE threads SET title = ? WHERE id = ?", &[json!(if title.is_empty() { None } else { Some(truncate(title, 80)) }), json!(id)])?;
        self.changed();
        Ok(())
    }

    /// Title of the active conversation, for messages ("Summary" for the phased one).
    pub fn conversation_label(&self, session_id: &str, thread: Option<&str>) -> String {
        match thread {
            None => "Summary".into(),
            Some(t) => self
                .store
                .row("SELECT n, title FROM threads WHERE id = ? AND session_id = ?", &[json!(t), json!(session_id)])
                .ok()
                .flatten()
                .map(|r| str_of(&r, "title").map(String::from).unwrap_or_else(|| format!("Follow-up {}", r["n"])))
                .unwrap_or_else(|| "a follow-up".into()),
        }
    }

    /// Make `thread` (None = the phased conversation) the one the agent talks to.
    /// Switching restarts the agent process on that conversation's id; refused mid-turn.
    pub fn activate_conversation(&self, session_id: &str, thread: Option<&str>) -> Result<()> {
        let s = self.session(session_id)?;
        let current = str_of(&s, "activeThread");
        if current == thread {
            return Ok(());
        }
        if let Some(t) = thread {
            if self.store.scalar_i64("SELECT COUNT(*) FROM threads WHERE id = ? AND session_id = ?", &[json!(t), json!(session_id)])? == 0 {
                bail!("Follow-up not found");
            }
        }
        let busy = self.store.scalar_i64("SELECT COUNT(*) FROM turns WHERE session_id = ? AND status = 'running'", &[json!(session_id)])? > 0;
        if busy {
            bail!("Claude is working in “{}”. Wait for it to finish or stop it.", self.conversation_label(session_id, current));
        }
        self.agents.stop(session_id);
        self.store.exec("UPDATE sessions SET active_thread = ? WHERE id = ?", &[json!(thread), json!(session_id)])?;
        self.changed();
        Ok(())
    }

    /// Writes `provider_started` on the active conversation.
    pub fn set_provider_started(&self, session_id: &str, started: bool) -> Result<()> {
        let n = self.store.exec(
            "UPDATE threads SET provider_started = ? WHERE id = (SELECT active_thread FROM sessions WHERE id = ?)",
            &[json!(started as i64), json!(session_id)],
        )?;
        if n == 0 {
            self.store.exec("UPDATE sessions SET provider_started = ? WHERE id = ?", &[json!(started as i64), json!(session_id)])?;
        }
        Ok(())
    }

    /// `/clear` on the active conversation: a fresh Claude conversation id.
    pub fn reset_conversation(&self, session_id: &str) -> Result<()> {
        let id = new_uuid();
        let n = self.store.exec(
            "UPDATE threads SET provider_session_id = ?, provider_started = 0 WHERE id = (SELECT active_thread FROM sessions WHERE id = ?)",
            &[json!(id), json!(session_id)],
        )?;
        if n == 0 {
            self.store.exec("UPDATE sessions SET provider_session_id = ?, provider_started = 0 WHERE id = ?", &[json!(id), json!(session_id)])?;
        }
        Ok(())
    }

    /// The agent's `set_title`: names the active follow-up, or the session while it is still untitled
    /// (an explicitly titled session keeps the plain rename behaviour). The branch rename runs after.
    pub fn agent_set_title(self: &Arc<Self>, session_id: &str, title: &str) -> Result<()> {
        let s = self.session(session_id)?;
        if let Some(t) = str_of(&s, "activeThread") {
            return self.thread_rename(t, title);
        }
        if let Some(prev) = self.set_session_title(session_id, title)? {
            self.spawn_branch_rename(prev);
        }
        Ok(())
    }

    /// Give an untitled session its title, and its provisional branch a matching name.
    pub async fn name_session(&self, session_id: &str, title: &str) -> Result<()> {
        if let Some(prev) = self.set_session_title(session_id, title)? {
            self.rename_provisional_branch(&prev).await?;
        }
        Ok(())
    }

    /// Sets the title. Returns the session as it was when it was still untitled (a rename is due).
    fn set_session_title(&self, session_id: &str, title: &str) -> Result<Option<Value>> {
        let title = truncate(title.trim(), 80);
        if title.is_empty() {
            return Ok(None);
        }
        let s = self.session(session_id)?;
        self.store.exec("UPDATE sessions SET title = ?, provisional = 0 WHERE id = ?", &[json!(title), json!(session_id)])?;
        self.changed();
        Ok((s["provisional"] == 1).then(|| {
            let mut s = s;
            s["title"] = json!(title);
            s
        }))
    }

    fn spawn_branch_rename(self: &Arc<Self>, prev: Value) {
        let buli = self.clone();
        tokio::spawn(async move {
            let _ = buli.rename_provisional_branch(&prev).await;
        });
    }

    /// The branch is renamed at most once, never after it was pushed, never over an existing branch.
    /// The worktree folder keeps its name.
    async fn rename_provisional_branch(&self, s: &Value) -> Result<()> {
        let session_id = s["id"].as_str().unwrap_or_default();
        if s["workspace"] != "worktree" {
            return Ok(());
        }
        let (Some(branch), Some(wt)) = (str_of(s, "branch"), str_of(s, "worktreePath")) else { return Ok(()) };
        if !is_provisional_branch(branch, session_id) || !Path::new(wt).exists() {
            return Ok(());
        }
        let name = slug(s["title"].as_str().unwrap_or(""), 40);
        if name.is_empty() {
            return Ok(());
        }
        let prefix = branch.rsplit_once('/').map(|(p, _)| p).unwrap_or("buli");
        let target = format!("{prefix}/{name}");
        let cwd = Path::new(wt);
        let blocked = if git::upstream(cwd).await.is_some() {
            Some(format!("Kept branch `{branch}`: it was already pushed."))
        } else if git::branch_exists(cwd, &target).await || git::remote_branch_exists(cwd, &target).await {
            Some(format!("Kept branch `{branch}`: `{target}` already exists."))
        } else {
            None
        };
        if let Some(note) = blocked {
            return self.system_note(session_id, &note);
        }
        match git::rename_branch(cwd, branch, &target).await {
            Ok(()) => {
                self.store.exec("UPDATE sessions SET branch = ? WHERE id = ?", &[json!(target), json!(session_id)])?;
                self.system_note(session_id, &format!("Branch renamed to `{target}`."))?;
            }
            Err(e) => self.system_note(session_id, &format!("Kept branch `{branch}`: {e}"))?,
        }
        self.changed();
        Ok(())
    }

    /// End of a turn: an untitled session falls back to the first words of its first message.
    pub fn name_session_fallback(self: &Arc<Self>, session_id: &str) {
        let Ok(s) = self.session(session_id) else { return };
        if s["provisional"] != 1 {
            return;
        }
        let first = self
            .store
            .row("SELECT payload_json FROM journal WHERE session_id = ? AND kind = 'user' ORDER BY seq LIMIT 1", &[json!(session_id)])
            .ok()
            .flatten()
            .and_then(|r| r["payload"]["text"].as_str().map(fallback_title))
            .filter(|t| !t.is_empty());
        let Some(title) = first else { return };
        if let Ok(Some(prev)) = self.set_session_title(session_id, &title) {
            self.spawn_branch_rename(prev);
        }
    }

    /// Ahead of the first message of a follow-up: what the session did, and where its documents are.
    pub fn followup_preamble(&self, s: &Value) -> Result<String> {
        let sid = s["id"].as_str().unwrap_or_default();
        let summary = self
            .store
            .row("SELECT payload_json FROM summaries WHERE session_id = ?", &[json!(sid)])?
            .map(|r| summary_markdown(&r["payload"]))
            .unwrap_or_else(|| "(no summary was saved)".into());
        Ok(format!(
            "[Buli · follow-up] This is a follow-up conversation on branch `{}`, after the Summary phase of “{}”. \
             No phases or gates: you may read, edit and run code directly. \
             The intent, spec and plan are in `intent/{}/` if you need them. \
             Start by naming this follow-up with `set_title` (3–6 words).\n\nWhat was done:\n{}",
            s["branch"].as_str().unwrap_or("?"),
            s["title"].as_str().unwrap_or(""),
            crate::phases::session_folder(s),
            summary
        ))
    }
}

fn summary_markdown(d: &Value) -> String {
    let mut out = String::new();
    if let Some(o) = d["outcome"].as_str() {
        out.push_str(o);
        out.push('\n');
    }
    if let Some(c) = d["context"].as_str() {
        out.push_str(&format!("\nContext: {c}\n"));
    }
    for area in d["changes"].as_array().into_iter().flatten() {
        out.push_str(&format!("\n{}:\n", area["area"].as_str().unwrap_or("Changes")));
        for i in area["items"].as_array().into_iter().flatten() {
            out.push_str(&format!("- {}\n", i.as_str().unwrap_or("")));
        }
    }
    for (label, key) in [("Decisions", "decisions"), ("Follow-ups", "followUps")] {
        let items: Vec<&str> = d[key].as_array().into_iter().flatten().filter_map(|v| v.as_str()).collect();
        if !items.is_empty() {
            out.push_str(&format!("\n{label}:\n"));
            for i in items {
                out.push_str(&format!("- {i}\n"));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_titles() {
        assert_eq!(fallback_title("Fix the sidebar scroll when a section is long"), "Fix the sidebar scroll when a section is long");
        assert_eq!(fallback_title("\n  look at @/tmp/a.png please\nsecond line"), "look at please");
        let long = "word ".repeat(30);
        assert!(fallback_title(&long).chars().count() <= 60);
        assert_eq!(fallback_title("Hello, world: "), "Hello, world");
    }

    #[test]
    fn provisional_branches() {
        assert_eq!(provisional_branch("john", "4f2a1c"), "john/session-4f2a1c");
        assert!(is_provisional_branch("john/session-4f2a1c", "ses_abc4f2a1c"));
        assert!(!is_provisional_branch("john/my-feature", "ses_abc4f2a1c"));
    }
}
