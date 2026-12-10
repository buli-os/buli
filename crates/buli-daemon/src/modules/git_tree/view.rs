//! Git Tree: the repository graph, refs and working-copy status of a space, plus a whitelist of
//! write operations and an AI commit message. Everything shells out to `git`, like `git.rs`.
//!
//! A *working copy* is one checkout of the space's repository, identified by its absolute path
//! as listed by `git worktree list` (the main checkout included). Operations that touch files run
//! there; the graph always shows every ref.

use crate::git::{count_lines, parse_diff};
use crate::util::str_of;
use crate::Buli;
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use tokio::process::Command;

const PAGE_MAX: usize = 2000;
const TREE_MAX: usize = 20_000;
const BLOB_MAX: u64 = 1_000_000;
const PROMPT_DIFF_MAX: usize = 12_000;
pub const SUBJECT_MAX: usize = 72;

/// Raw `git` call in `dir`: never prompts, never opens an editor, never takes optional locks
/// on reads. Returns (success, stdout bytes, stderr).
async fn run(dir: &Path, args: &[&str]) -> Result<(bool, Vec<u8>, String)> {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_EDITOR", "true")
        .env("GIT_SEQUENCE_EDITOR", "true")
        .env("GIT_MERGE_AUTOEDIT", "no")
        .env("PATH", crate::agents_detect::augmented_path())
        .stdin(Stdio::null())
        .output()
        .await
        .map_err(|e| anyhow!("git is not available: {e}"))?;
    Ok((out.status.success(), out.stdout, String::from_utf8_lossy(&out.stderr).trim().to_string()))
}

/// `git` that must succeed; stdout as text.
async fn git(dir: &Path, args: &[&str]) -> Result<String> {
    let (ok, out, err) = run(dir, args).await?;
    if !ok {
        bail!("{}", clean_err(&err, args));
    }
    Ok(String::from_utf8_lossy(&out).to_string())
}

/// Read-only `git`: does not refresh the index behind a running session's back.
async fn read(dir: &Path, args: &[&str]) -> Result<String> {
    let mut full = vec!["--no-optional-locks"];
    full.extend_from_slice(args);
    git(dir, &full).await
}

fn clean_err(err: &str, args: &[&str]) -> String {
    let lines: Vec<&str> = err
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty() && !l.starts_with("hint:"))
        .map(|l| l.strip_prefix("error: ").or_else(|| l.strip_prefix("fatal: ")).unwrap_or(l))
        .collect();
    if lines.is_empty() {
        format!("git {} failed", args.first().unwrap_or(&""))
    } else {
        lines.join("\n")
    }
}

/// Arguments come from the UI: refuse anything git could read as an option.
fn arg<'a>(p: &'a Value, key: &str) -> Result<&'a str> {
    let v = str_of(p, key).map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| anyhow!("Missing parameter: {key}"))?;
    if v.starts_with('-') {
        bail!("Invalid {key}: {v}");
    }
    Ok(v)
}

fn paths(p: &Value) -> Result<Vec<String>> {
    let list: Vec<String> = p["paths"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
    if list.is_empty() {
        bail!("No file selected");
    }
    Ok(list)
}

async fn valid_branch_name(dir: &Path, name: &str) -> Result<()> {
    if name.starts_with('-') || git(dir, &["check-ref-format", "--branch", name]).await.is_err() {
        bail!("“{name}” is not a valid branch name");
    }
    Ok(())
}

/// One write at a time per repository: two quick clicks must not race for `index.lock`.
fn repo_lock(repo: &Path) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<parking_lot::Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(Default::default).lock().entry(repo.to_path_buf()).or_default().clone()
}

/// Files whose content never goes into a prompt.
pub fn is_sensitive(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    name.starts_with(".env") || name.ends_with(".pem") || name.ends_with(".key") || name.starts_with("credentials") || name.starts_with("id_rsa") || name.starts_with("id_ed25519")
}

/// First line of a model reply, made into a commit subject.
pub fn clean_subject(raw: &str) -> String {
    let line = raw.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with("```")).unwrap_or("");
    let line = line.trim_matches(|c| c == '"' || c == '\'' || c == '`' || c == '*').trim();
    let line = line.strip_prefix("Commit message:").unwrap_or(line).trim();
    let mut s: String = line.chars().take(SUBJECT_MAX).collect();
    while s.ends_with('.') || s.ends_with(' ') {
        s.pop();
    }
    s
}

/// `[ahead 2, behind 1]` → (2, 1).
fn track(t: &str) -> (i64, i64) {
    let num = |k: &str| t.split(k).nth(1).and_then(|r| r.trim().split([',', ']']).next()).and_then(|n| n.trim().parse().ok()).unwrap_or(0);
    (num("ahead"), num("behind"))
}

/// Status letter for `git status --porcelain=v2` X/Y codes.
fn kind_of(c: char) -> &'static str {
    match c {
        'A' => "A",
        'D' => "D",
        'R' => "R",
        'C' => "A",
        'T' => "M",
        _ => "M",
    }
}

/// Merge, rebase or cherry-pick left half-done in a working copy.
async fn op_state(dir: &Path) -> Value {
    let Ok(gd) = git(dir, &["rev-parse", "--absolute-git-dir"]).await else { return json!(null) };
    let gd = PathBuf::from(gd.trim());
    let num = |f: &str| std::fs::read_to_string(gd.join(f)).ok().and_then(|s| s.trim().parse::<i64>().ok());
    if gd.join("rebase-merge").is_dir() {
        let head = std::fs::read_to_string(gd.join("rebase-merge/head-name")).unwrap_or_default();
        return json!({ "op": "rebase", "step": num("rebase-merge/msgnum"), "total": num("rebase-merge/end"), "branch": head.trim().trim_start_matches("refs/heads/") });
    }
    if gd.join("rebase-apply").is_dir() {
        return json!({ "op": "rebase", "step": num("rebase-apply/next"), "total": num("rebase-apply/last") });
    }
    if gd.join("MERGE_HEAD").is_file() {
        let msg = std::fs::read_to_string(gd.join("MERGE_MSG")).unwrap_or_default();
        return json!({ "op": "merge", "message": msg.lines().next().unwrap_or("") });
    }
    if gd.join("CHERRY_PICK_HEAD").is_file() {
        let sha = std::fs::read_to_string(gd.join("CHERRY_PICK_HEAD")).unwrap_or_default();
        return json!({ "op": "cherry-pick", "sha": sha.trim() });
    }
    if gd.join("REVERT_HEAD").is_file() {
        return json!({ "op": "revert" });
    }
    json!(null)
}

pub struct WorkingCopy {
    pub repo: PathBuf,
    pub dir: PathBuf,
}

impl Buli {
    fn space_repo(&self, space_id: &str) -> Result<PathBuf> {
        let space = self.space(space_id)?;
        let repo = str_of(&space, "repoPath").ok_or_else(|| anyhow!("This space has no repository"))?;
        let repo = PathBuf::from(repo);
        if !repo.join(".git").exists() {
            bail!("{} is not a git repository", repo.display());
        }
        Ok(repo)
    }

    /// The checkout `checkout` names (an absolute worktree path; empty or "main" = the main one).
    pub(super) async fn working_copy(&self, space_id: &str, checkout: Option<&str>) -> Result<WorkingCopy> {
        let repo = self.space_repo(space_id)?;
        let Some(want) = checkout.filter(|c| !c.is_empty() && *c != "main") else {
            return Ok(WorkingCopy { dir: repo.clone(), repo });
        };
        let want = PathBuf::from(want);
        let known = crate::git::worktree_list(&repo).await?;
        let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let hit = known.iter().filter_map(|w| str_of(w, "path")).map(PathBuf::from).find(|p| canon(p) == canon(&want));
        match hit {
            Some(dir) => Ok(WorkingCopy { repo, dir }),
            None => bail!("{} is not a checkout of this repository", want.display()),
        }
    }

    /// Sessions of the space that work in a checkout of its repository.
    fn space_sessions(&self, space_id: &str) -> Result<Vec<Value>> {
        self.store.rows(
            "SELECT s.id, s.title, s.status, s.workspace, s.worktree_path FROM sessions s JOIN sections c ON c.id = s.section_id WHERE c.space_id = ? ORDER BY s.updated_at DESC",
            &[json!(space_id)],
        )
    }

    // ------------------------------------------------------------------ reads

    pub(super) async fn git_refs(&self, space_id: &str, checkout: Option<&str>) -> Result<Value> {
        let wc = self.working_copy(space_id, checkout).await?;
        let repo = &wc.repo;
        let head_branch = read(&wc.dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await.map(|s| s.trim().to_string()).ok();
        let head_sha = read(&wc.dir, &["rev-parse", "--verify", "--quiet", "HEAD"]).await.map(|s| s.trim().to_string()).ok();

        let raw = read(repo, &["for-each-ref", "--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(upstream:short)%1f%(upstream:track)%1f%(worktreepath)%1f%(committerdate:unix)", "refs/heads", "refs/remotes", "refs/tags"]).await?;
        let (mut branches, mut remotes, mut tags) = (vec![], vec![], vec![]);
        for line in raw.lines() {
            let f: Vec<&str> = line.split('\x1f').collect();
            if f.len() < 7 {
                continue;
            }
            let at = f[6].parse::<i64>().unwrap_or(0);
            if let Some(name) = f[0].strip_prefix("refs/heads/") {
                let (ahead, behind) = track(f[4]);
                branches.push(json!({
                    "name": name, "sha": f[1], "upstream": (!f[3].is_empty()).then_some(f[3]), "ahead": ahead, "behind": behind,
                    "gone": f[4].contains("gone"), "worktree": (!f[5].is_empty()).then_some(f[5]), "current": head_branch.as_deref() == Some(name), "at": at,
                }));
            } else if let Some(name) = f[0].strip_prefix("refs/remotes/") {
                if !name.ends_with("/HEAD") {
                    remotes.push(json!({ "name": name, "sha": f[1], "at": at }));
                }
            } else if let Some(name) = f[0].strip_prefix("refs/tags/") {
                tags.push(json!({ "name": name, "sha": if f[2].is_empty() { f[1] } else { f[2] }, "annotated": !f[2].is_empty(), "at": at }));
            }
        }
        tags.sort_by(|a, b| b["at"].as_i64().cmp(&a["at"].as_i64()));

        let stash_raw = read(repo, &["stash", "list", "--format=%gd%x1f%H%x1f%gs%x1f%ct"]).await.unwrap_or_default();
        let stashes: Vec<Value> = stash_raw
            .lines()
            .filter_map(|l| {
                let f: Vec<&str> = l.split('\x1f').collect();
                (f.len() >= 4).then(|| json!({ "ref": f[0], "sha": f[1], "message": f[2], "at": f[3].parse::<i64>().unwrap_or(0) }))
            })
            .collect();

        // Worktrees, each tied to the Buli session that owns it (if any).
        let sessions = self.space_sessions(space_id)?;
        let canon = |p: &str| std::fs::canonicalize(p).map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|_| p.to_string());
        let wt_raw = read(repo, &["worktree", "list", "--porcelain"]).await.unwrap_or_default();
        let mut worktrees = vec![];
        let mut cur = json!({});
        for line in wt_raw.lines().chain(std::iter::once("")) {
            if line.is_empty() {
                if let Some(path) = str_of(&cur, "path").map(String::from) {
                    let main = worktrees.is_empty();
                    let owner = if main {
                        // Sessions without a worktree share the main checkout: only one that is
                        // working right now is worth pointing at.
                        sessions.iter().find(|s| s["workspace"] != "worktree" && s["status"] == "running")
                    } else {
                        sessions.iter().find(|s| str_of(s, "worktreePath").map(canon) == Some(canon(&path)))
                    };
                    let rel = Path::new(&path).strip_prefix(repo).map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|_| path.clone());
                    cur["main"] = json!(main);
                    cur["name"] = json!(if main { repo.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default() } else { Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default() });
                    cur["rel"] = json!(if main { String::new() } else { rel });
                    cur["sessionId"] = owner.map(|s| s["id"].clone()).unwrap_or(Value::Null);
                    cur["sessionTitle"] = owner.map(|s| s["title"].clone()).unwrap_or(Value::Null);
                    // In the main checkout only a running session counts: idle ones merely live there.
                    cur["owned"] = json!(!main && owner.is_some());
                    cur["running"] = json!(owner.is_some_and(|s| s["status"] == "running"));
                    cur["current"] = json!(canon(&path) == canon(&wc.dir.to_string_lossy()));
                    worktrees.push(cur);
                }
                cur = json!({});
            } else if let Some(p) = line.strip_prefix("worktree ") {
                cur["path"] = json!(p);
            } else if let Some(h) = line.strip_prefix("HEAD ") {
                cur["sha"] = json!(h);
            } else if let Some(b) = line.strip_prefix("branch ") {
                cur["branch"] = json!(b.trim_start_matches("refs/heads/"));
            } else if line == "detached" {
                cur["detached"] = json!(true);
            } else if line.starts_with("prunable") {
                cur["prunable"] = json!(true);
            }
        }

        let remote_names: Vec<String> = read(repo, &["remote"]).await.unwrap_or_default().lines().map(String::from).collect();
        let mut state = op_state(&wc.dir).await;
        if !state.is_null() {
            let st = read(&wc.dir, &["status", "--porcelain=v2", "-z"]).await.unwrap_or_default();
            state["conflicted"] = json!(st.split('\0').filter(|e| e.starts_with("u ")).count());
        }
        Ok(json!({
            "repo": repo, "dir": wc.dir,
            "head": { "branch": head_branch, "sha": head_sha },
            "branches": branches, "remotes": remotes, "remoteNames": remote_names, "tags": tags, "stashes": stashes,
            "worktrees": worktrees, "state": state,
        }))
    }

    /// Commits across all refs (stashes aside), newest first in topological order.
    pub(super) async fn git_log(&self, space_id: &str, checkout: Option<&str>, skip: usize, limit: usize, q: Option<&str>) -> Result<Value> {
        let wc = self.working_copy(space_id, checkout).await?;
        let limit = limit.clamp(1, PAGE_MAX);
        let (skip_s, limit_s) = (format!("--skip={skip}"), format!("--max-count={limit}"));
        let fmt = "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%D%x1f%b%x1e";
        let mut args = vec!["log", "--topo-order", "--exclude=refs/stash", "--all", fmt, &skip_s, &limit_s];
        let grep;
        if let Some(q) = q.map(str::trim).filter(|q| !q.is_empty()) {
            grep = format!("--grep={q}");
            args.extend(["-i", "-F", &grep]);
        }
        let raw = match read(&wc.dir, &args).await {
            Ok(r) => r,
            // A repository without a single commit yet.
            Err(e) if e.to_string().contains("does not have any commits") => String::new(),
            Err(e) => return Err(e),
        };
        // Commits the working copy's HEAD cannot reach: usually few, so cheap to list.
        let off_head: HashSet<String> = read(&wc.dir, &["rev-list", "--max-count=20000", "--exclude=refs/stash", "--all", "--not", "HEAD"]).await.unwrap_or_default().lines().map(String::from).collect();
        let commits: Vec<Value> = raw
            .split('\x1e')
            .map(|r| r.trim_start_matches('\n'))
            .filter(|r| !r.is_empty())
            .filter_map(|r| {
                let f: Vec<&str> = r.splitn(8, '\x1f').collect();
                (f.len() == 8).then(|| {
                    json!({
                        "sha": f[0], "parents": f[1].split_whitespace().collect::<Vec<_>>(), "author": f[2], "email": f[3],
                        "at": f[4].parse::<i64>().unwrap_or(0), "subject": f[5],
                        "refs": f[6].split(", ").filter(|s| !s.is_empty()).collect::<Vec<_>>(),
                        "hasBody": !f[7].trim().is_empty(), "onHead": !off_head.contains(f[0]),
                    })
                })
            })
            .collect();
        Ok(json!({ "commits": commits, "more": commits.len() == limit }))
    }

    /// One commit: metadata, full message, files changed (against the first parent).
    pub(super) async fn git_show(&self, space_id: &str, sha: &str) -> Result<Value> {
        let repo = self.space_repo(space_id)?;
        if sha.starts_with('-') {
            bail!("Invalid commit");
        }
        let raw = read(&repo, &["show", "-s", "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ct%x1f%D%x1f%B", sha]).await?;
        let f: Vec<&str> = raw.splitn(9, '\x1f').collect();
        if f.len() < 9 {
            bail!("Commit not found");
        }
        let parents: Vec<&str> = f[1].split_whitespace().collect();
        let names = match parents.first() {
            Some(p) => read(&repo, &["diff-tree", "-r", "-z", "-M", "--name-status", p, f[0]]).await?,
            None => read(&repo, &["diff-tree", "-r", "-z", "-M", "--name-status", "--root", f[0]]).await?,
        };
        let parts: Vec<&str> = names.split('\0').collect();
        let mut files = vec![];
        let mut i = 0;
        while i < parts.len() {
            let code = parts[i];
            i += 1;
            if code.is_empty() || code.len() > 5 || !code.chars().next().is_some_and(|c| c.is_ascii_uppercase()) {
                continue;
            }
            let c = code.chars().next().unwrap();
            let mut from = None;
            if c == 'R' || c == 'C' {
                from = parts.get(i).map(|s| s.to_string());
                i += 1;
            }
            if let Some(path) = parts.get(i) {
                files.push(json!({ "path": path, "kind": kind_of(c), "from": from }));
            }
            i += 1;
        }
        Ok(json!({
            "sha": f[0], "parents": parents, "author": f[2], "email": f[3], "at": f[4].parse::<i64>().unwrap_or(0),
            "committer": f[5], "committedAt": f[6].parse::<i64>().unwrap_or(0),
            "refs": f[7].split(", ").filter(|s| !s.is_empty()).collect::<Vec<_>>(), "message": f[8].trim_end(), "files": files,
        }))
    }

    pub(super) async fn git_show_diff(&self, space_id: &str, sha: &str, path: &str) -> Result<Value> {
        let repo = self.space_repo(space_id)?;
        if sha.starts_with('-') {
            bail!("Invalid commit");
        }
        let parent = read(&repo, &["rev-parse", "--verify", "--quiet", &format!("{sha}^1")]).await.ok().map(|s| s.trim().to_string());
        let raw = match parent {
            Some(p) => read(&repo, &["diff", "--no-color", "-M", "-U3", &p, sha, "--", path]).await?,
            None => read(&repo, &["show", "--no-color", "--format=", sha, "--", path]).await?,
        };
        Ok(json!(parse_diff(&raw)))
    }

    pub(super) async fn git_tree(&self, space_id: &str, sha: &str) -> Result<Value> {
        let repo = self.space_repo(space_id)?;
        if sha.starts_with('-') {
            bail!("Invalid commit");
        }
        let raw = read(&repo, &["ls-tree", "-r", "-z", "--name-only", sha]).await?;
        let all: Vec<&str> = raw.split('\0').filter(|s| !s.is_empty()).collect();
        Ok(json!({ "paths": all.iter().take(TREE_MAX).collect::<Vec<_>>(), "truncated": all.len() > TREE_MAX }))
    }

    pub(super) async fn git_blob(&self, space_id: &str, sha: &str, path: &str) -> Result<Value> {
        let repo = self.space_repo(space_id)?;
        if sha.starts_with('-') {
            bail!("Invalid commit");
        }
        let spec = format!("{sha}:{path}");
        let size: u64 = read(&repo, &["cat-file", "-s", &spec]).await?.trim().parse().unwrap_or(0);
        if size > BLOB_MAX {
            return Ok(json!({ "tooLarge": true, "size": size }));
        }
        let (ok, bytes, err) = run(&repo, &["--no-optional-locks", "cat-file", "blob", &spec]).await?;
        if !ok {
            bail!("{}", clean_err(&err, &["cat-file"]));
        }
        if bytes.iter().take(8000).any(|b| *b == 0) {
            return Ok(json!({ "binary": true, "size": size }));
        }
        Ok(json!({ "text": String::from_utf8_lossy(&bytes), "size": size }))
    }

    /// Staged, unstaged and conflicted files of a working copy.
    pub(super) async fn git_status(&self, space_id: &str, checkout: Option<&str>) -> Result<Value> {
        let wc = self.working_copy(space_id, checkout).await?;
        let raw = read(&wc.dir, &["status", "--porcelain=v2", "-z", "--untracked-files=all"]).await?;
        let (mut staged, mut unstaged, mut conflicted) = (vec![], vec![], vec![]);
        let parts: Vec<&str> = raw.split('\0').collect();
        let mut i = 0;
        while i < parts.len() {
            let e = parts[i];
            i += 1;
            let mut it = e.splitn(2, ' ');
            let (tag, rest) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
            let field = |n: usize| rest.splitn(n + 1, ' ').nth(n).unwrap_or("");
            match tag {
                "1" | "2" => {
                    let xy: Vec<char> = field(0).chars().collect();
                    let path = if tag == "1" { rest.splitn(8, ' ').nth(7).unwrap_or("") } else { rest.splitn(9, ' ').nth(8).unwrap_or("") };
                    let from = if tag == "2" {
                        i += 1;
                        parts.get(i - 1).map(|s| s.to_string())
                    } else {
                        None
                    };
                    if path.starts_with(".worktrees/") {
                        continue;
                    }
                    if xy.first().is_some_and(|c| *c != '.') {
                        staged.push(json!({ "path": path, "kind": kind_of(xy[0]), "from": from }));
                    }
                    if xy.get(1).is_some_and(|c| *c != '.') {
                        unstaged.push(json!({ "path": path, "kind": kind_of(xy[1]) }));
                    }
                }
                "u" => {
                    let path = rest.splitn(10, ' ').nth(9).unwrap_or("");
                    conflicted.push(json!({ "path": path, "kind": "U", "how": field(0) }));
                }
                "?" if !rest.starts_with(".worktrees/") => unstaged.push(json!({ "path": rest, "kind": "?" })),
                _ => {}
            }
        }
        Ok(json!({ "staged": staged, "unstaged": unstaged, "conflicted": conflicted }))
    }

    /// Diff of one file of a working copy: what is staged, or what is not yet. Conflicted files
    /// come back as their content with the markers tagged (`o` ours, `t` theirs, `h` marker).
    pub(super) async fn git_status_diff(&self, space_id: &str, checkout: Option<&str>, path: &str, staged: bool) -> Result<Value> {
        let wc = self.working_copy(space_id, checkout).await?;
        let dir = &wc.dir;
        let conflicted = read(dir, &["ls-files", "-u", "--", path]).await.map(|s| !s.trim().is_empty()).unwrap_or(false);
        if conflicted && !staged {
            let text = std::fs::read_to_string(dir.join(path)).unwrap_or_default();
            let mut side = "";
            let lines: Vec<Value> = text
                .lines()
                .enumerate()
                .map(|(i, l)| {
                    let n = i as i64 + 1;
                    if l.starts_with("<<<<<<<") {
                        side = "o";
                        json!({ "k": "h", "n": n, "s": l })
                    } else if l.starts_with("=======") && !side.is_empty() {
                        side = "t";
                        json!({ "k": "h", "n": n, "s": l })
                    } else if l.starts_with(">>>>>>>") {
                        side = "";
                        json!({ "k": "h", "n": n, "s": l })
                    } else if l.starts_with("|||||||") {
                        json!({ "k": "h", "n": n, "s": l })
                    } else {
                        json!({ "k": side, "n": n, "s": l })
                    }
                })
                .collect();
            return Ok(json!(lines));
        }
        let tracked = read(dir, &["ls-files", "--error-unmatch", "--", path]).await.is_ok();
        let raw = if staged {
            read(dir, &["diff", "--cached", "--no-color", "-M", "-U3", "--", path]).await?
        } else if tracked || !dir.join(path).exists() {
            read(dir, &["diff", "--no-color", "-U3", "--", path]).await?
        } else {
            let bytes = std::fs::read(dir.join(path)).unwrap_or_default();
            if bytes.iter().take(8000).any(|b| *b == 0) {
                return Ok(json!([]));
            }
            let text = String::from_utf8_lossy(&bytes);
            let n = count_lines(&bytes);
            format!("@@ -0,0 +1,{n} @@\n{}", text.lines().map(|l| format!("+{l}")).collect::<Vec<_>>().join("\n"))
        };
        Ok(json!(parse_diff(&raw)))
    }

    /// What deleting a branch and/or a worktree would lose: uncommitted files in the worktree,
    /// commits found on no other branch or remote. The UI asks twice when anything would be lost.
    /// A branch checked out in a worktree comes with that worktree (git cannot delete it alone).
    pub(super) async fn git_delete_plan(&self, space_id: &str, branch: Option<&str>, worktree: Option<&str>) -> Result<Value> {
        let repo = self.space_repo(space_id)?;
        let canon = |p: &str| std::fs::canonicalize(p).map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|_| p.to_string());
        let wts = crate::git::worktree_list(&repo).await?;
        let main_path = wts.first().and_then(|w| str_of(w, "path")).map(canon);
        let branch = branch.filter(|b| !b.is_empty());
        let wt_path = worktree.filter(|w| !w.is_empty()).map(canon).or_else(|| branch.and_then(|b| wts.iter().skip(1).find(|w| w["branch"] == b).and_then(|w| str_of(w, "path")).map(canon)));

        let wt = match wt_path {
            None => Value::Null,
            Some(path) => {
                let entry = wts.iter().find(|w| str_of(w, "path").map(canon).as_deref() == Some(path.as_str())).ok_or_else(|| anyhow!("{path} is not a checkout of this repository"))?;
                let dir = Path::new(&path);
                let files: Vec<String> = if dir.exists() {
                    read(dir, &["status", "--porcelain", "--untracked-files=all"]).await.unwrap_or_default().lines().filter_map(|l| l.get(3..)).filter(|f| !f.starts_with(".worktrees/")).map(String::from).collect()
                } else {
                    vec![]
                };
                let sessions = self.space_sessions(space_id)?;
                let owner = sessions.iter().find(|s| str_of(s, "worktreePath").map(canon).as_deref() == Some(path.as_str()));
                json!({
                    "path": path, "name": dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
                    "branch": entry.get("branch").filter(|b| *b != "(detached)"), "main": main_path.as_deref() == Some(path.as_str()),
                    "dirty": files.len(), "files": files.iter().take(8).collect::<Vec<_>>(),
                    "sessionId": owner.map(|s| s["id"].clone()), "sessionTitle": owner.map(|s| s["title"].clone()),
                    "running": owner.is_some_and(|s| s["status"] == "running"),
                })
            }
        };

        let br = match branch {
            None => Value::Null,
            Some(name) => {
                let full = format!("refs/heads/{name}");
                if read(&repo, &["rev-parse", "--verify", "--quiet", &full]).await.is_err() {
                    bail!("There is no branch named {name}");
                }
                let head = read(&repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await.map(|s| s.trim().to_string()).ok();
                // Commits that no other branch and no remote holds: deleting the branch loses them.
                let exclude = format!("--exclude={name}");
                let only_here: i64 = read(&repo, &["rev-list", "--count", &full, "--not", &exclude, "--branches", "--remotes"]).await.ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
                let default = crate::git::default_branch(&repo).await.ok().filter(|d| d != name);
                let mut merged = false;
                if let Some(d) = &default {
                    merged = run(&repo, &["merge-base", "--is-ancestor", &full, &format!("refs/heads/{d}")]).await.map(|r| r.0).unwrap_or(false);
                }
                // A squash merge leaves no shared history: trust Buli's record of it.
                if !merged {
                    merged = self
                        .store
                        .row("SELECT 1 AS m FROM sessions s JOIN sections c ON c.id = s.section_id WHERE c.space_id = ? AND s.branch = ? AND s.merged_at IS NOT NULL", &[json!(space_id), json!(name)])?
                        .is_some();
                }
                let remote = read(&repo, &["config", "--get", &format!("branch.{name}.remote")]).await.map(|s| s.trim().to_string()).ok().filter(|r| !r.is_empty() && r != ".");
                let merge_ref = read(&repo, &["config", "--get", &format!("branch.{name}.merge")]).await.map(|s| s.trim().trim_start_matches("refs/heads/").to_string()).ok();
                let upstream = match (&remote, &merge_ref) {
                    (Some(r), Some(m)) if read(&repo, &["rev-parse", "--verify", "--quiet", &format!("refs/remotes/{r}/{m}")]).await.is_ok() => Some(format!("{r}/{m}")),
                    _ => None,
                };
                json!({
                    "name": name, "current": head.as_deref() == Some(name), "onlyHere": only_here,
                    "mergedInto": if merged { json!(default.as_deref().unwrap_or("the default branch")) } else { Value::Null },
                    "upstream": upstream,
                })
            }
        };
        let risky = wt["dirty"].as_u64().unwrap_or(0) > 0 || (br["onlyHere"].as_i64().unwrap_or(0) > 0 && br["mergedInto"].is_null());
        Ok(json!({ "branch": br, "worktree": wt, "risky": risky }))
    }

    // ------------------------------------------------------------------ writes

    /// Run one whitelisted operation in a working copy. A merge, rebase or cherry-pick that
    /// stops on conflicts is not an error: it returns `{ conflict: true }`.
    pub(super) async fn git_op(&self, space_id: &str, p: &Value) -> Result<Value> {
        let op = str_of(p, "op").ok_or_else(|| anyhow!("Missing parameter: op"))?;
        let args = &p["args"];
        let wc = self.working_copy(space_id, str_of(p, "checkout")).await?;
        let lock = repo_lock(&wc.repo);
        let _guard = lock.lock().await;
        let dir = wc.dir.as_path();
        let out = self.git_op_inner(space_id, &wc, dir, op, args).await;
        super::watch::notify(self, space_id, "refs");
        out
    }

    async fn git_op_inner(&self, space_id: &str, wc: &WorkingCopy, dir: &Path, op: &str, a: &Value) -> Result<Value> {
        let ok = || Ok(json!({}));
        match op {
            "stage" => {
                let ps = paths(a)?;
                let mut args = vec!["add", "-A", "--"];
                args.extend(ps.iter().map(String::as_str));
                git(dir, &args).await?;
                ok()
            }
            "unstage" => {
                let ps = paths(a)?;
                let has_head = git(dir, &["rev-parse", "--verify", "--quiet", "HEAD"]).await.is_ok();
                let mut args = if has_head { vec!["restore", "--staged", "--"] } else { vec!["rm", "--cached", "-r", "-q", "--"] };
                args.extend(ps.iter().map(String::as_str));
                git(dir, &args).await?;
                ok()
            }
            "discard" => {
                for path in paths(a)? {
                    if git(dir, &["ls-files", "--error-unmatch", "--", &path]).await.is_ok() {
                        git(dir, &["restore", "--worktree", "--", &path]).await?;
                    } else {
                        git(dir, &["clean", "-f", "-q", "--", &path]).await?;
                    }
                }
                ok()
            }
            "commit" => {
                let msg = str_of(a, "message").map(str::trim).unwrap_or("");
                let amend = a["amend"] == true;
                if msg.is_empty() && !amend {
                    bail!("Write a commit message first");
                }
                let mut args = vec!["commit"];
                if amend {
                    args.push("--amend");
                }
                if msg.is_empty() {
                    args.push("--no-edit");
                } else {
                    args.extend(["-m", msg]);
                }
                let out = git(dir, &args).await?;
                Ok(json!({ "output": out.lines().next().unwrap_or("") }))
            }
            "checkout" => {
                let target = arg(a, "ref")?;
                let locals: Vec<String> = git(dir, &["for-each-ref", "--format=%(refname:short)", "refs/heads"]).await?.lines().map(String::from).collect();
                if locals.iter().any(|b| b == target) {
                    git(dir, &["switch", target]).await?;
                } else if git(dir, &["rev-parse", "--verify", "--quiet", &format!("refs/remotes/{target}")]).await.is_ok() {
                    // A remote branch: check out a local branch tracking it.
                    let local = target.split_once('/').map(|x| x.1).unwrap_or(target);
                    if locals.iter().any(|b| b == local) {
                        git(dir, &["switch", local]).await?;
                    } else {
                        git(dir, &["switch", "--track", "-c", local, target]).await?;
                    }
                } else {
                    git(dir, &["switch", "--detach", target]).await?;
                }
                ok()
            }
            "branchCreate" => {
                let name = arg(a, "name")?;
                valid_branch_name(dir, name).await?;
                let at = str_of(a, "at").filter(|s| !s.is_empty() && !s.starts_with('-')).unwrap_or("HEAD");
                if a["checkout"] == true {
                    git(dir, &["switch", "-c", name, at]).await?;
                } else {
                    git(dir, &["branch", name, at]).await?;
                }
                ok()
            }
            "branchRename" => {
                let (from, to) = (arg(a, "from")?, arg(a, "to")?);
                valid_branch_name(dir, to).await?;
                git(dir, &["branch", "-m", from, to]).await?;
                ok()
            }
            "branchDelete" => {
                let name = arg(a, "name")?;
                let flag = if a["force"] == true { "-D" } else { "-d" };
                match git(dir, &["branch", flag, name]).await {
                    Err(e) if e.to_string().contains("not fully merged") => Ok(json!({ "notMerged": true })),
                    Err(e) => Err(e),
                    Ok(_) => ok(),
                }
            }
            "merge" => {
                let r = arg(a, "ref")?;
                let mut args = vec!["merge", "--no-edit"];
                if a["noFf"] == true {
                    args.push("--no-ff");
                }
                args.push(r);
                self.may_conflict(dir, &args).await
            }
            "rebase" => {
                let onto = arg(a, "onto")?;
                self.may_conflict(dir, &["rebase", onto]).await
            }
            "cherryPick" => {
                let sha = arg(a, "sha")?;
                let parents = git(dir, &["rev-list", "--parents", "-n", "1", sha]).await?;
                if parents.split_whitespace().count() > 2 {
                    self.may_conflict(dir, &["cherry-pick", "-m", "1", sha]).await
                } else {
                    self.may_conflict(dir, &["cherry-pick", sha]).await
                }
            }
            "continue" | "abort" | "skip" => {
                let state = op_state(dir).await;
                let what = state["op"].as_str().ok_or_else(|| anyhow!("Nothing to {op}: no merge, rebase or cherry-pick in progress"))?;
                if op == "skip" && what != "rebase" && what != "cherry-pick" {
                    bail!("Only a rebase or a cherry-pick can skip a commit");
                }
                let flag = format!("--{op}");
                if op == "continue" && what == "merge" {
                    // `merge --continue` needs everything resolved and staged; it then commits.
                    return self.may_conflict(dir, &["commit", "--no-edit"]).await;
                }
                self.may_conflict(dir, &[what, &flag]).await
            }
            "stashPush" => {
                let msg = str_of(a, "message").map(str::trim).filter(|s| !s.is_empty());
                let mut args = vec!["stash", "push"];
                if a["untracked"] != false {
                    args.push("--include-untracked");
                }
                if let Some(m) = msg {
                    args.extend(["-m", m]);
                }
                let out = git(dir, &args).await?;
                if out.contains("No local changes") {
                    bail!("No local changes to stash");
                }
                ok()
            }
            "stashApply" | "stashPop" | "stashDrop" => {
                // The stash stack is shared by every worktree and session: resolve the entry by
                // its commit, so a stash pushed meanwhile elsewhere never shifts what we touch.
                let sha = arg(a, "sha")?;
                let list = git(&wc.repo, &["stash", "list", "--format=%gd %H"]).await?;
                let r = list.lines().find_map(|l| l.split_once(' ').filter(|(_, h)| *h == sha).map(|(r, _)| r.to_string())).ok_or_else(|| anyhow!("That stash no longer exists"))?;
                let verb = match op {
                    "stashApply" => "apply",
                    "stashPop" => "pop",
                    _ => "drop",
                };
                if verb == "drop" {
                    git(dir, &["stash", "drop", &r]).await?;
                    return ok();
                }
                self.may_conflict(dir, &["stash", verb, &r]).await
            }
            "tagCreate" => {
                let name = arg(a, "name")?;
                if git(dir, &["check-ref-format", &format!("refs/tags/{name}")]).await.is_err() {
                    bail!("“{name}” is not a valid tag name");
                }
                let at = str_of(a, "at").filter(|s| !s.is_empty() && !s.starts_with('-')).unwrap_or("HEAD");
                match str_of(a, "message").map(str::trim).filter(|s| !s.is_empty()) {
                    Some(m) => git(dir, &["tag", "-a", name, "-m", m, at]).await?,
                    None => git(dir, &["tag", name, at]).await?,
                };
                ok()
            }
            "tagDelete" => {
                git(dir, &["tag", "-d", arg(a, "name")?]).await?;
                ok()
            }
            "tagPush" => {
                let name = arg(a, "name")?;
                let remote = self.remote_for(dir, str_of(a, "remote")).await?;
                git(dir, &["push", &remote, &format!("refs/tags/{name}")]).await?;
                ok()
            }
            "fetch" => {
                git(dir, &["fetch", "--all", "--prune"]).await?;
                ok()
            }
            "pull" => {
                let mode = if a["rebase"] == true { "--rebase" } else if a["merge"] == true { "--no-rebase" } else { "--ff-only" };
                match self.may_conflict(dir, &["pull", mode]).await {
                    Err(e) if mode == "--ff-only" && (e.to_string().contains("Not possible to fast-forward") || e.to_string().contains("diverging")) => Ok(json!({ "diverged": true })),
                    other => other,
                }
            }
            "push" => {
                let branch = match str_of(a, "branch").filter(|s| !s.is_empty()) {
                    Some(b) => b.to_string(),
                    None => git(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await.map_err(|_| anyhow!("Not on a branch: check out a branch to push it"))?.trim().to_string(),
                };
                if branch.starts_with('-') {
                    bail!("Invalid branch");
                }
                let upstream = git(dir, &["rev-parse", "--abbrev-ref", &format!("{branch}@{{upstream}}")]).await.ok();
                match upstream {
                    Some(u) => {
                        let u = u.trim();
                        let (remote, rb) = u.split_once('/').ok_or_else(|| anyhow!("Unexpected upstream {u}"))?;
                        git(dir, &["push", remote, &format!("refs/heads/{branch}:refs/heads/{rb}")]).await?;
                    }
                    None => {
                        let remote = self.remote_for(dir, str_of(a, "remote")).await?;
                        git(dir, &["push", "-u", &remote, &format!("refs/heads/{branch}:refs/heads/{branch}")]).await?;
                    }
                }
                ok()
            }
            "setUpstream" => {
                let (branch, upstream) = (arg(a, "branch")?, arg(a, "upstream")?);
                git(dir, &["branch", &format!("--set-upstream-to={upstream}"), branch]).await?;
                ok()
            }
            "delete" => {
                let branch = str_of(a, "branch").filter(|b| !b.is_empty());
                let worktree = str_of(a, "worktree").filter(|w| !w.is_empty());
                if branch.is_none() && worktree.is_none() {
                    bail!("Nothing to delete");
                }
                let plan = self.git_delete_plan(space_id, branch, worktree).await?;
                let (w, b) = (&plan["worktree"], &plan["branch"]);
                if w["main"] == true {
                    bail!(match branch {
                        Some(name) if worktree.is_none() => format!("{name} is checked out in the main checkout. Check out another branch first."),
                        _ => "The main checkout cannot be removed".to_string(),
                    });
                }
                if b["current"] == true {
                    bail!("{} is checked out in the main checkout. Check out another branch first.", branch.unwrap_or_default());
                }
                if worktree.is_none() && !w.is_null() {
                    bail!("{} is checked out in the worktree {}. Delete the worktree with it.", branch.unwrap_or_default(), w["name"].as_str().unwrap_or(""));
                }
                if w["running"] == true {
                    bail!("Claude is working in this worktree. Stop the session first.");
                }
                // Anything that would be lost needs the second confirmation.
                if plan["risky"] == true && a["force"] != true {
                    return Ok(json!({ "needsConfirm": true, "plan": plan }));
                }
                // The worktree first: git refuses to delete a branch checked out somewhere.
                if let Some(path) = str_of(w, "path") {
                    let sid = str_of(w, "sessionId").map(String::from);
                    if let Some(sid) = &sid {
                        self.agents.stop(sid);
                    }
                    crate::git::worktree_remove(&wc.repo, Path::new(path)).await?;
                    if let Some(sid) = &sid {
                        self.store.exec(
                            "UPDATE sessions SET worktree_removed_at = ?, active_thread = NULL, status = 'done', unread = 0, updated_at = ? WHERE id = ?",
                            &[json!(crate::util::now_ms()), json!(crate::util::now_ms()), json!(sid)],
                        )?;
                        self.system_note(sid, "Worktree deleted from Git Tree. This session is read-only.")?;
                        self.changed();
                    }
                }
                if let Some(name) = branch {
                    if a["remote"] == true {
                        if let Some(up) = str_of(b, "upstream") {
                            let remote = read(&wc.repo, &["config", "--get", &format!("branch.{name}.remote")]).await?.trim().to_string();
                            let target = up.strip_prefix(&format!("{remote}/")).unwrap_or(up).to_string();
                            git(&wc.repo, &["push", &remote, "--delete", &target]).await?;
                        }
                    }
                    git(&wc.repo, &["branch", "-D", name]).await?;
                }
                ok()
            }
            "worktreeRemove" => {
                let path = arg(a, "path")?;
                let canon = |p: &str| std::fs::canonicalize(p).map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|_| p.to_string());
                if canon(path) == canon(&wc.repo.to_string_lossy()) {
                    bail!("The main checkout cannot be removed");
                }
                if self.space_sessions(space_id)?.iter().any(|s| str_of(s, "worktreePath").map(canon) == Some(canon(path))) {
                    bail!("This worktree belongs to a session. Archive or delete the session instead.");
                }
                git(&wc.repo, &["worktree", "remove", path]).await?;
                ok()
            }
            other => bail!("Unknown git operation: {other}"),
        }
    }

    /// Run something that can stop on conflicts; report them instead of failing.
    async fn may_conflict(&self, dir: &Path, args: &[&str]) -> Result<Value> {
        let (success, out, err) = run(dir, args).await?;
        if success {
            return Ok(json!({ "output": String::from_utf8_lossy(&out).lines().last().unwrap_or("") }));
        }
        let state = op_state(dir).await;
        let st = read(dir, &["status", "--porcelain=v2", "-z"]).await.unwrap_or_default();
        let conflicted = st.split('\0').filter(|e| e.starts_with("u ")).count();
        if !state.is_null() || conflicted > 0 {
            return Ok(json!({ "conflict": true, "conflicted": conflicted, "state": state }));
        }
        let text = if err.is_empty() { String::from_utf8_lossy(&out).to_string() } else { err };
        bail!("{}", clean_err(&text, args))
    }

    async fn remote_for(&self, dir: &Path, want: Option<&str>) -> Result<String> {
        let remotes: Vec<String> = git(dir, &["remote"]).await?.lines().map(String::from).collect();
        if let Some(w) = want.filter(|w| !w.is_empty()) {
            return remotes.into_iter().find(|r| r == w).ok_or_else(|| anyhow!("No remote named {w}"));
        }
        if remotes.iter().any(|r| r == "origin") {
            return Ok("origin".into());
        }
        remotes.into_iter().next().ok_or_else(|| anyhow!("This repository has no remote to push to"))
    }

    // ------------------------------------------------------------------ AI commit message

    /// A short Conventional Commits subject for what is staged, written by a one-shot Claude
    /// call with no tools. Sensitive files are named but never shown to the model.
    pub(super) async fn git_suggest_message(&self, space_id: &str, checkout: Option<&str>, amend: bool) -> Result<Value> {
        let wc = self.working_copy(space_id, checkout).await?;
        let dir = &wc.dir;
        let base: Vec<&str> = if amend { vec!["diff", "--cached", "HEAD~1"] } else { vec!["diff", "--cached"] };
        let mut names_args = base.clone();
        names_args.extend(["--name-only", "-z"]);
        let names = match read(dir, &names_args).await {
            Ok(n) => n,
            // Amending the very first commit: compare with the empty tree.
            Err(_) if amend => read(dir, &["diff", "--cached", "--root", "--name-only", "-z"]).await.unwrap_or_default(),
            Err(e) => return Err(e),
        };
        let files: Vec<&str> = names.split('\0').filter(|s| !s.is_empty()).collect();
        if files.is_empty() {
            bail!("Stage files first");
        }
        let (secret, shown): (Vec<&str>, Vec<&str>) = files.iter().partition(|f| is_sensitive(f));
        let mut diff = String::new();
        if !shown.is_empty() {
            let mut args = base.clone();
            args.extend(["--no-color", "-U2", "--"]);
            args.extend(shown.iter().take(400));
            diff = read(dir, &args).await.unwrap_or_default();
        }
        if diff.len() > PROMPT_DIFF_MAX {
            let mut stat_args = base.clone();
            stat_args.extend(["--stat=120", "--"]);
            stat_args.extend(shown.iter().take(400));
            let stat = read(dir, &stat_args).await.unwrap_or_default();
            let mut cut = PROMPT_DIFF_MAX;
            while !diff.is_char_boundary(cut) {
                cut -= 1;
            }
            diff = format!("{stat}\n(diff truncated)\n{}", &diff[..cut]);
        }
        let recent = read(dir, &["log", "-5", "--format=%s"]).await.unwrap_or_default();
        let mut prompt = String::new();
        if !recent.trim().is_empty() {
            prompt.push_str("Recent commit subjects in this repository (follow their style):\n");
            prompt.push_str(&recent);
            prompt.push('\n');
        }
        for s in &secret {
            prompt.push_str(&format!("{s} (file omitted)\n"));
        }
        prompt.push_str("Staged changes:\n");
        prompt.push_str(&diff);

        let reply = self.claude_one_shot(dir, COMMIT_SYSTEM, &prompt, 30).await?;
        let message = clean_subject(&reply);
        if message.is_empty() {
            bail!("Claude returned an empty message");
        }
        Ok(json!({ "message": message, "omitted": secret }))
    }
}

const COMMIT_SYSTEM: &str = "You write git commit messages. Reply with exactly one line and nothing else: a Conventional Commits subject \
`type(scope): summary` (scope optional; types: feat, fix, refactor, perf, docs, test, build, ci, chore, style). \
English, imperative mood, at most 72 characters, no trailing period, no body, no quotes, no code fences.";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_model_replies() {
        assert_eq!(clean_subject("feat(git): add log endpoint."), "feat(git): add log endpoint");
        assert_eq!(clean_subject("\n```\n\"fix: handle empty repo\"\n```"), "fix: handle empty repo");
        assert_eq!(clean_subject("`docs: update readme`\n\nBody here"), "docs: update readme");
        let long = format!("feat: {}", "x".repeat(100));
        assert_eq!(clean_subject(&long).chars().count(), SUBJECT_MAX);
    }

    #[test]
    fn spots_sensitive_files() {
        for p in [".env", "app/.env.local", "certs/server.pem", "k/private.key", "credentials.json", "~/.ssh/id_rsa"] {
            assert!(is_sensitive(p), "{p}");
        }
        for p in ["src/env.ts", "README.md", "keyboard.rs"] {
            assert!(!is_sensitive(p), "{p}");
        }
    }

    #[test]
    fn parses_tracking() {
        assert_eq!(track("[ahead 2, behind 1]"), (2, 1));
        assert_eq!(track("[behind 3]"), (0, 3));
        assert_eq!(track(""), (0, 0));
    }
}
