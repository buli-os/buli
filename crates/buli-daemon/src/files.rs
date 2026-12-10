//! File browsing for the IDE view: checkouts (main, worktrees, branches), tree, file content.

use crate::util::str_of;
use crate::{git, Buli};
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const MAX_FILES: usize = 20_000;
const MAX_BYTES: u64 = 1_500_000;

pub struct Checkout {
    pub kind: String,
    pub branch: String,
    /// Folder on disk; `None` for a branch browsed straight from git.
    pub dir: Option<PathBuf>,
    pub repo: PathBuf,
    pub base: Option<String>,
}

impl Buli {
    pub async fn resolve_checkout(&self, space_id: &str, checkout_id: &str) -> Result<Checkout> {
        let space = self.space(space_id)?;
        let repo = PathBuf::from(str_of(&space, "repoPath").ok_or_else(|| anyhow!("This space has no repository"))?);
        if checkout_id == "main" || checkout_id.is_empty() {
            let branch = git::current_branch(&repo).await.unwrap_or_else(|_| "main".into());
            return Ok(Checkout { kind: "main".into(), branch, dir: Some(repo.clone()), repo, base: None });
        }
        if let Some(b) = checkout_id.strip_prefix("br:") {
            return Ok(Checkout { kind: "branch".into(), branch: b.to_string(), dir: None, repo, base: None });
        }
        let s = self.session(checkout_id)?;
        let wt = str_of(&s, "worktreePath").ok_or_else(|| anyhow!("This session has no worktree"))?;
        Ok(Checkout { kind: "worktree".into(), branch: s["branch"].as_str().unwrap_or_default().to_string(), dir: Some(PathBuf::from(wt)), repo, base: str_of(&s, "base").map(|s| s.to_string()) })
    }

    /// `{ paths: [...], changes: [{path, add, del, kind}], root }`
    pub async fn file_tree(&self, space_id: &str, checkout_id: &str) -> Result<Value> {
        let co = self.resolve_checkout(space_id, checkout_id).await?;
        match &co.dir {
            Some(dir) => {
                let paths = list_files(dir);
                let changes = if co.kind == "worktree" { git::changes(dir, co.base.as_deref(), false).await.unwrap_or_default() } else { git::changes(dir, None, false).await.unwrap_or_default() };
                Ok(json!({ "paths": paths, "changes": changes, "root": dir, "truncated": paths.len() >= MAX_FILES }))
            }
            None => {
                let out = git::git(&co.repo, &["ls-tree", "-r", "--name-only", &co.branch]).await?;
                let paths: Vec<&str> = out.lines().take(MAX_FILES).collect();
                Ok(json!({ "paths": paths, "changes": [], "root": null, "readOnly": true }))
            }
        }
    }

    pub async fn file_read(&self, space_id: &str, checkout_id: &str, path: &str) -> Result<Value> {
        if path.contains("..") || path.starts_with('/') {
            bail!("Invalid path");
        }
        let co = self.resolve_checkout(space_id, checkout_id).await?;
        let (bytes, added, deleted) = match &co.dir {
            Some(dir) => {
                let abs = dir.join(path);
                if !abs.exists() {
                    // Deleted in this checkout: show the base version.
                    let base = co.base.clone().unwrap_or_else(|| "HEAD".into());
                    let text = git::git(dir, &["show", &format!("{base}:{path}")]).await.unwrap_or_default();
                    (text.into_bytes(), vec![], true)
                } else {
                    let meta = std::fs::metadata(&abs)?;
                    if meta.len() > MAX_BYTES {
                        return Ok(json!({ "tooLarge": true, "size": meta.len() }));
                    }
                    let base = if co.kind == "worktree" { co.base.as_deref() } else { None };
                    (std::fs::read(&abs)?, git::added_lines(dir, base, path).await, false)
                }
            }
            None => (git::git(&co.repo, &["show", &format!("{}:{path}", co.branch)]).await?.into_bytes(), vec![], false),
        };
        if bytes.iter().take(8000).any(|b| *b == 0) {
            return Ok(json!({ "binary": true, "size": bytes.len() }));
        }
        // Editable when the file is on disk as valid UTF-8 (a lossy round trip would corrupt it).
        let utf8 = std::str::from_utf8(&bytes).is_ok();
        let read_only = co.dir.is_none() || deleted || !utf8;
        Ok(json!({ "text": String::from_utf8_lossy(&bytes), "added": added, "deleted": deleted, "abs": co.dir.as_ref().map(|d| d.join(path)), "rev": rev_of(&bytes), "readOnly": read_only }))
    }

    /// Show a file or folder in Finder.
    pub async fn reveal(&self, abs: &str) -> Result<()> {
        let p = Path::new(abs);
        if !p.exists() {
            bail!("{} no longer exists", p.display());
        }
        if std::env::var_os("BULI_NO_OPEN").is_none() {
            tokio::process::Command::new("open").arg("-R").arg(p).status().await?;
        }
        Ok(())
    }

    /// Open a file with the default app for its type, or a URL in the browser.
    pub async fn open_external(&self, target: &str) -> Result<()> {
        if !(target.starts_with("https://") || target.starts_with("http://")) && !Path::new(target).exists() {
            bail!("{target} no longer exists");
        }
        if std::env::var_os("BULI_NO_OPEN").is_none() {
            tokio::process::Command::new("open").arg(target).status().await?;
        }
        Ok(())
    }
}

/// A cheap fingerprint of a file's bytes, to notice it changed under the editor.
pub(crate) fn rev_of(bytes: &[u8]) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut h);
    format!("{:x}-{}", h.finish(), bytes.len())
}

/// Files under `dir`, honouring .gitignore. Hidden files are included; `.git` and `.worktrees` are not.
pub fn list_files(dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let walker = ignore::WalkBuilder::new(dir)
        .hidden(false)
        .git_ignore(true)
        .git_exclude(true)
        .parents(true)
        .filter_entry(|e| {
            let n = e.file_name().to_string_lossy();
            n != ".git" && n != ".worktrees" && n != "node_modules"
        })
        .build();
    for entry in walker.flatten() {
        if entry.file_type().is_some_and(|t| t.is_file()) {
            if let Ok(rel) = entry.path().strip_prefix(dir) {
                out.push(rel.to_string_lossy().to_string());
                if out.len() >= MAX_FILES {
                    break;
                }
            }
        }
    }
    out.sort();
    out
}
