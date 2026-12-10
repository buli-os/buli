//! Shipping a session's branch from Buli: commit, push, pull request, merge, clean up.
//! Summary's "Ship this branch" card and the right panel both use these.

use crate::util::{now_ms, str_of};
use crate::{git, Buli};
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

impl Buli {
    /// Everything the ship card needs to decide which action comes next.
    pub async fn ship_status(&self, session_id: &str) -> Result<Value> {
        let s = self.session(session_id)?;
        if s["spaceKind"] != "dev" {
            return Ok(json!({ "workspace": null }));
        }
        let base = str_of(&s, "base");
        let mut out = json!({
            "workspace": s["workspace"], "branch": s["branch"], "base": base,
            "dirty": 0, "ahead": 0, "hasRemote": false, "upstream": false, "unpushed": 0,
            "pr": null, "gh": false, "mergedAt": s["mergedAt"], "worktreeRemoved": !s["worktreeRemovedAt"].is_null(),
            "mainCheckout": null,
        });
        if !s["worktreeRemovedAt"].is_null() {
            return Ok(out);
        }
        let cwd = self.session_cwd(&s);
        let has_remote = git::has_remote(&cwd).await;
        let upstream = git::upstream(&cwd).await;
        out["dirty"] = json!(git::dirty_count(&cwd).await.unwrap_or(0));
        out["ahead"] = json!(match base {
            Some(b) => git::count_commits(&cwd, &format!("{b}..HEAD")).await,
            None => 0,
        });
        out["hasRemote"] = json!(has_remote);
        out["upstream"] = json!(upstream.is_some());
        out["unpushed"] = json!(if upstream.is_some() { git::count_commits(&cwd, "@{u}..HEAD").await } else { 0 });
        if has_remote {
            out["gh"] = json!(git::gh_ready(&cwd).await);
            if let Some(pr) = git::pr_status(&cwd).await {
                if pr["number"] != s["pr"] {
                    self.store.exec("UPDATE sessions SET pr_number = ?, pr_url = ? WHERE id = ?", &[pr["number"].clone(), pr["url"].clone(), json!(session_id)])?;
                    self.changed();
                }
                if pr["state"] == "MERGED" && s["mergedAt"].is_null() {
                    let now = now_ms();
                    self.store.exec("UPDATE sessions SET merged_at = ? WHERE id = ?", &[json!(now), json!(session_id)])?;
                    out["mergedAt"] = json!(now);
                    self.changed();
                }
                out["pr"] = pr;
            }
        } else if let Some(repo) = str_of(&s, "repoPath") {
            let repo = Path::new(repo);
            out["mainCheckout"] = json!({
                "branch": git::current_branch(repo).await.ok(),
                "clean": git::dirty_count(repo).await.map(|n| n == 0).unwrap_or(false),
            });
        }
        Ok(out)
    }

    pub async fn ship_commit(&self, session_id: &str, message: &str) -> Result<Value> {
        let message = message.trim();
        if message.is_empty() {
            bail!("Write a commit message first.");
        }
        let (s, cwd) = self.ship_target(session_id)?;
        let n = git::dirty_count(&cwd).await?;
        let committed = git::commit_all(&cwd, message).await?;
        if !committed {
            bail!("Nothing to commit.");
        }
        let first = message.lines().next().unwrap_or(message);
        self.system_note(session_id, &format!("Committed {n} file{} on `{}`: {first}", if n == 1 { "" } else { "s" }, s["branch"].as_str().unwrap_or("?")))?;
        self.changed();
        Ok(json!({ "committed": true }))
    }

    pub async fn ship_push(&self, session_id: &str) -> Result<Value> {
        let (s, cwd) = self.ship_target(session_id)?;
        git::push(&cwd).await?;
        self.system_note(session_id, &format!("Pushed `{}` to origin.", s["branch"].as_str().unwrap_or("?")))?;
        self.changed();
        Ok(json!({}))
    }

    /// Squash the session's branch into its base, in the user's main checkout (repositories without a remote).
    pub async fn ship_merge_local(&self, session_id: &str) -> Result<Value> {
        let (s, cwd) = self.ship_target(session_id)?;
        if s["workspace"] != "worktree" {
            bail!("Only worktree sessions can be merged from Buli.");
        }
        if git::dirty_count(&cwd).await? > 0 {
            bail!("Commit the remaining changes first.");
        }
        let repo = PathBuf::from(str_of(&s, "repoPath").ok_or_else(|| anyhow!("This space has no repository"))?);
        let branch = str_of(&s, "branch").ok_or_else(|| anyhow!("This session has no branch"))?;
        let base = str_of(&s, "base").ok_or_else(|| anyhow!("This session has no base branch"))?;
        git::merge_squash_local(&repo, branch, base, s["title"].as_str().unwrap_or(branch)).await?;
        self.store.exec("UPDATE sessions SET merged_at = ? WHERE id = ?", &[json!(now_ms()), json!(session_id)])?;
        self.system_note(session_id, &format!("Merged `{branch}` into `{base}` (squash)."))?;
        self.changed();
        Ok(json!({}))
    }

    pub fn ship_mark_merged(&self, session_id: &str) -> Result<()> {
        self.store.exec("UPDATE sessions SET merged_at = COALESCE(merged_at, ?) WHERE id = ?", &[json!(now_ms()), json!(session_id)])?;
        Ok(())
    }

    /// Remove the worktree (and the branch once merged), close the session. Its history stays, read-only.
    pub async fn ship_cleanup(&self, session_id: &str) -> Result<Value> {
        let s = self.session(session_id)?;
        if s["workspace"] != "worktree" {
            bail!("Only worktree sessions can be cleaned up.");
        }
        if !s["worktreeRemovedAt"].is_null() {
            bail!("The worktree was already removed.");
        }
        let repo = PathBuf::from(str_of(&s, "repoPath").ok_or_else(|| anyhow!("This space has no repository"))?);
        self.agents.stop(session_id);
        let _ = self.mark_interrupted(session_id);
        self.runs.stop_for_session(self, session_id);
        self.sim_release(session_id);
        if let Some(wt) = str_of(&s, "worktreePath") {
            git::worktree_remove(&repo, Path::new(wt)).await?;
        }
        let mut deleted = false;
        if let Some(branch) = str_of(&s, "branch") {
            // A squash merge leaves no common history, so git cannot tell it was merged: trust Buli's record.
            deleted = git::delete_branch(&repo, branch, !s["mergedAt"].is_null()).await.is_ok();
        }
        if s["phase"] == "summary" {
            self.approve_quietly(session_id, "summary")?;
        }
        self.store.exec(
            "UPDATE sessions SET worktree_removed_at = ?, active_thread = NULL, status = 'done', unread = 0, updated_at = ? WHERE id = ?",
            &[json!(now_ms()), json!(now_ms()), json!(session_id)],
        )?;
        self.system_note(
            session_id,
            &format!("Worktree removed{}. This session is read-only.", if deleted { " and local branch deleted" } else { "; the branch is kept in git" }),
        )?;
        self.changed();
        Ok(json!({ "branchDeleted": deleted }))
    }

    fn ship_target(&self, session_id: &str) -> Result<(Value, PathBuf)> {
        let s = self.session(session_id)?;
        if s["spaceKind"] != "dev" {
            bail!("This session has no repository.");
        }
        if !s["worktreeRemovedAt"].is_null() {
            bail!("The worktree was removed — this session is read-only.");
        }
        let cwd = self.session_cwd(&s);
        Ok((s, cwd))
    }
}
