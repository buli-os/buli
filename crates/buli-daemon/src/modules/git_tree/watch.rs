//! Live refresh for Git Tree: while a client has the view open, watch the space's repository
//! (FSEvents on macOS) and tell clients what changed, debounced:
//! `{ type: "git", spaceId, scope: "refs" | "files" }`. `refs` = commits, branches, HEAD,
//! index or stash moved (git metadata); `files` = only working files changed.

use crate::Buli;
use anyhow::Result;
use notify::{RecursiveMode, Watcher};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;
use tokio::sync::mpsc;

const DEBOUNCE_REFS: Duration = Duration::from_millis(400);
const DEBOUNCE_FILES: Duration = Duration::from_millis(1000);

struct Entry {
    count: usize,
    _watcher: notify::RecommendedWatcher,
}

fn registry() -> &'static parking_lot::Mutex<HashMap<String, Entry>> {
    static R: OnceLock<parking_lot::Mutex<HashMap<String, Entry>>> = OnceLock::new();
    R.get_or_init(Default::default)
}

/// Tell clients now (after an operation Buli ran itself).
pub fn notify(buli: &Buli, space_id: &str, scope: &str) {
    buli.emit(json!({ "type": "git", "spaceId": space_id, "scope": scope }));
}

/// Noise we never refresh for: build output, dependencies, git's object store and lock files.
fn ignored(p: &Path) -> bool {
    let s = p.to_string_lossy();
    s.contains("/node_modules/") || s.contains("/target/") || s.contains("/.git/objects/") || s.ends_with(".lock") || s.contains("/.buli-") || s.contains("/dist/")
}

fn is_git_meta(p: &Path) -> bool {
    p.components().any(|c| c.as_os_str() == ".git")
}

/// Stop watching every repository (the module was turned off).
pub fn unwatch_all() {
    registry().lock().clear();
}

pub fn is_watching(space_id: &str) -> bool {
    registry().lock().contains_key(space_id)
}

impl Buli {
    pub(super) async fn git_watch(self: &std::sync::Arc<Self>, space_id: &str) -> Result<()> {
        if let Some(e) = registry().lock().get_mut(space_id) {
            e.count += 1;
            return Ok(());
        }
        let space = self.space(space_id)?;
        let repo = PathBuf::from(crate::util::str_of(&space, "repoPath").ok_or_else(|| anyhow::anyhow!("This space has no repository"))?);
        // Worktrees living outside the repository folder are watched too.
        let mut roots = vec![repo.clone()];
        for w in crate::git::worktree_list(&repo).await.unwrap_or_default() {
            if let Some(p) = w["path"].as_str().map(PathBuf::from) {
                if !p.starts_with(&repo) && p.is_dir() {
                    roots.push(p);
                }
            }
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<bool>();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            let paths: Vec<&PathBuf> = ev.paths.iter().filter(|p| !ignored(p)).collect();
            if paths.is_empty() {
                return;
            }
            let _ = tx.send(paths.iter().any(|p| is_git_meta(p)));
        })?;
        for r in &roots {
            watcher.watch(r, RecursiveMode::Recursive)?;
        }

        // Debounce: refs changes win over file-only changes.
        let bus = self.bus.clone();
        let sid = space_id.to_string();
        tokio::spawn(async move {
            while let Some(first) = rx.recv().await {
                let mut refs = first;
                let deadline = tokio::time::Instant::now() + if refs { DEBOUNCE_REFS } else { DEBOUNCE_FILES };
                loop {
                    match tokio::time::timeout_at(deadline, rx.recv()).await {
                        Ok(Some(r)) => refs |= r,
                        Ok(None) => return,
                        Err(_) => break,
                    }
                }
                let _ = bus.send(json!({ "type": "git", "spaceId": sid, "scope": if refs { "refs" } else { "files" } }));
            }
        });

        registry().lock().insert(space_id.to_string(), Entry { count: 1, _watcher: watcher });
        Ok(())
    }

    pub(super) fn git_unwatch(&self, space_id: &str) {
        let mut r = registry().lock();
        if let Some(e) = r.get_mut(space_id) {
            e.count = e.count.saturating_sub(1);
            if e.count == 0 {
                // Dropping the watcher closes the channel, which ends the debounce task.
                r.remove(space_id);
            }
        }
    }
}
