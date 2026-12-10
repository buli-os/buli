//! Git Tree: the daemon's graph, refs, status and operations on a real temporary repository,
//! driven through the RPC surface. The AI commit message uses the scripted fake Claude.

use buli_daemon::{api::dispatch, Config, Core, Buli};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

fn shared() -> &'static tempfile::TempDir {
    static D: OnceLock<tempfile::TempDir> = OnceLock::new();
    D.get_or_init(|| tempfile::tempdir().unwrap())
}

fn prompt_dump() -> PathBuf {
    shared().path().join("prompt.txt")
}

fn init_env() {
    static ONCE: OnceLock<()> = OnceLock::new();
    ONCE.get_or_init(|| {
        let d = shared();
        // SAFETY: set once, before any test spawns a child process that reads them.
        unsafe {
            std::env::set_var("BULI_CLAUDE_PROJECTS_DIR", d.path());
            std::env::set_var("BULI_NO_OPEN", "1");
            std::env::set_var("FAKE_PROMPT_DUMP", prompt_dump());
        }
    });
}

fn fake_bin() -> String {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fake-claude.mjs");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755));
    }
    p.to_string_lossy().to_string()
}

struct T {
    buli: Core,
    space: String,
    section: String,
    repo: PathBuf,
    _dir: tempfile::TempDir,
}

fn sh(dir: &Path, cmd: &str) -> String {
    let out = std::process::Command::new("sh").arg("-c").arg(cmd).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "`{cmd}` failed: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).to_string()
}

async fn boot() -> T {
    init_env();
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("README.md"), "# Demo\n").unwrap();
    sh(&repo, "git init -q -b main && git config user.email t@t.t && git config user.name T && git add -A && git commit -q -m 'chore: init'");
    let repo = repo.canonicalize().unwrap();
    let buli = Buli::open(&dir.path().join("data"), Config { token: "t".into(), claude_bin: Some(fake_bin()), idle_secs: 900 }).unwrap();
    let p = rpc(&buli, "project.create", json!({ "name": "Demo", "repoPath": repo, "spaces": [{ "name": "App", "kind": "dev" }] })).await;
    let space = p["firstSpaceId"].as_str().unwrap().to_string();
    let snap = rpc(&buli, "snapshot", json!({})).await;
    let section = snap["sections"].as_array().unwrap().iter().find(|s| s["familyId"] == space.as_str()).unwrap()["id"].as_str().unwrap().to_string();
    T { buli, space, section, repo, _dir: dir }
}

async fn rpc(buli: &Core, method: &str, params: Value) -> Value {
    dispatch(buli, method, &params).await.unwrap_or_else(|e| panic!("{method} failed: {e}"))
}

async fn rpc_err(buli: &Core, method: &str, params: Value) -> String {
    dispatch(buli, method, &params).await.err().map(|e| e.to_string()).unwrap_or_else(|| panic!("{method} should have failed"))
}

impl T {
    async fn op(&self, op: &str, args: Value) -> Value {
        rpc(&self.buli, "git.op", json!({ "spaceId": self.space, "op": op, "args": args })).await
    }
    async fn op_err(&self, op: &str, args: Value) -> String {
        rpc_err(&self.buli, "git.op", json!({ "spaceId": self.space, "op": op, "args": args })).await
    }
    async fn op_in(&self, checkout: &Path, op: &str, args: Value) -> Value {
        rpc(&self.buli, "git.op", json!({ "spaceId": self.space, "checkout": checkout, "op": op, "args": args })).await
    }
    async fn refs(&self) -> Value {
        rpc(&self.buli, "git.refs", json!({ "spaceId": self.space })).await
    }
    async fn log(&self) -> Vec<Value> {
        rpc(&self.buli, "git.log", json!({ "spaceId": self.space })).await["commits"].as_array().unwrap().clone()
    }
    async fn status(&self) -> Value {
        rpc(&self.buli, "git.status", json!({ "spaceId": self.space })).await
    }
    fn write(&self, path: &str, text: &str) {
        let p = self.repo.join(path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
    fn names(v: &Value, key: &str) -> Vec<String> {
        v[key].as_array().unwrap().iter().map(|x| x["name"].as_str().or(x["path"].as_str()).unwrap().to_string()).collect()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn stage_commit_and_amend_show_up_in_the_log() {
    let t = boot().await;
    t.write("src/a.ts", "export const a = 1;\n");
    t.write("README.md", "# Demo\nmore\n");
    let st = t.status().await;
    assert_eq!(T::names(&st, "unstaged"), vec!["README.md", "src/a.ts"]);
    assert_eq!(st["unstaged"][1]["kind"], "?");
    assert!(st["staged"].as_array().unwrap().is_empty());

    t.op("stage", json!({ "paths": ["src/a.ts"] })).await;
    let st = t.status().await;
    assert_eq!(T::names(&st, "staged"), vec!["src/a.ts"]);
    assert_eq!(st["staged"][0]["kind"], "A");
    let diff = rpc(&t.buli, "git.statusDiff", json!({ "spaceId": t.space, "path": "src/a.ts", "staged": true })).await;
    assert!(diff.as_array().unwrap().iter().any(|l| l["k"] == "a" && l["s"] == "export const a = 1;"));

    t.op("unstage", json!({ "paths": ["src/a.ts"] })).await;
    assert!(t.status().await["staged"].as_array().unwrap().is_empty());
    assert!(t.op_err("commit", json!({ "message": "" })).await.contains("commit message"));

    t.op("stage", json!({ "paths": ["src/a.ts", "README.md"] })).await;
    t.op("commit", json!({ "message": "feat: add a" })).await;
    let log = t.log().await;
    assert_eq!(log.len(), 2);
    assert_eq!(log[0]["subject"], "feat: add a");
    assert_eq!(log[0]["parents"].as_array().unwrap().len(), 1);
    assert!(log[0]["refs"].as_array().unwrap().iter().any(|r| r == "HEAD -> main"));
    assert_eq!(log[0]["onHead"], true);

    t.write("src/b.ts", "b\n");
    t.op("stage", json!({ "paths": ["src/b.ts"] })).await;
    t.op("commit", json!({ "message": "feat: add a and b", "amend": true })).await;
    let log = t.log().await;
    assert_eq!(log.len(), 2, "amend rewrites the last commit");
    assert_eq!(log[0]["subject"], "feat: add a and b");
    let show = rpc(&t.buli, "git.show", json!({ "spaceId": t.space, "sha": log[0]["sha"] })).await;
    let files: Vec<&str> = show["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
    assert_eq!(files, vec!["README.md", "src/a.ts", "src/b.ts"]);

    // Discard: tracked file restored, untracked file removed.
    t.write("README.md", "scratch\n");
    t.write("tmp.txt", "x\n");
    t.op("discard", json!({ "paths": ["README.md", "tmp.txt"] })).await;
    assert_eq!(std::fs::read_to_string(t.repo.join("README.md")).unwrap(), "# Demo\nmore\n");
    assert!(!t.repo.join("tmp.txt").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn branches_tags_and_paging() {
    let t = boot().await;
    for i in 0..5 {
        t.write("n.txt", &format!("{i}\n"));
        sh(&t.repo, &format!("git add -A && git commit -q -m 'chore: step {i}'"));
    }
    t.op("branchCreate", json!({ "name": "feat/x", "checkout": true })).await;
    assert_eq!(t.refs().await["head"]["branch"], "feat/x");
    assert!(t.op_err("branchCreate", json!({ "name": "bad..name" })).await.contains("not a valid branch name"));
    assert!(t.op_err("branchCreate", json!({ "name": "--force" })).await.contains("Invalid"));

    t.write("x.txt", "x\n");
    sh(&t.repo, "git add -A && git commit -q -m 'feat: x'");
    t.op("checkout", json!({ "ref": "main" })).await;
    let refs = t.refs().await;
    assert_eq!(refs["head"]["branch"], "main");
    assert_eq!(T::names(&refs, "branches"), vec!["feat/x", "main"]);

    // An unmerged branch is not deleted without force.
    assert_eq!(t.op("branchDelete", json!({ "name": "feat/x" })).await["notMerged"], true);
    t.op("branchRename", json!({ "from": "feat/x", "to": "feat/y" })).await;
    let log = t.log().await;
    let x = log.iter().find(|c| c["subject"] == "feat: x").unwrap();
    assert_eq!(x["onHead"], false, "feat/y's commit is not reachable from main");
    t.op("tagCreate", json!({ "name": "v1.0.0", "at": x["sha"], "message": "First" })).await;
    let refs = t.refs().await;
    assert_eq!(refs["tags"][0]["name"], "v1.0.0");
    assert_eq!(refs["tags"][0]["sha"], x["sha"], "an annotated tag points at its commit");
    t.op("branchDelete", json!({ "name": "feat/y", "force": true })).await;
    t.op("tagDelete", json!({ "name": "v1.0.0" })).await;
    let refs = t.refs().await;
    assert_eq!(T::names(&refs, "branches"), vec!["main"]);
    assert!(refs["tags"].as_array().unwrap().is_empty());

    // Paging.
    let page = rpc(&t.buli, "git.log", json!({ "spaceId": t.space, "skip": 2, "limit": 2 })).await;
    assert_eq!(page["commits"].as_array().unwrap().len(), 2);
    assert_eq!(page["more"], true);
    assert_eq!(page["commits"][0]["subject"], "chore: step 2");
    let found = rpc(&t.buli, "git.log", json!({ "spaceId": t.space, "q": "STEP 3" })).await;
    assert_eq!(found["commits"].as_array().unwrap().len(), 1);

    // Tree and blob at a commit.
    let first = log.last().unwrap()["sha"].clone();
    let tree = rpc(&t.buli, "git.tree", json!({ "spaceId": t.space, "sha": first })).await;
    assert_eq!(tree["paths"], json!(["README.md"]));
    let blob = rpc(&t.buli, "git.blob", json!({ "spaceId": t.space, "sha": first, "path": "README.md" })).await;
    assert_eq!(blob["text"], "# Demo\n");

    assert!(t.op_err("rm -rf", json!({})).await.contains("Unknown git operation"));
}

#[tokio::test(flavor = "multi_thread")]
async fn merge_conflict_can_be_aborted_or_resolved() {
    let t = boot().await;
    sh(&t.repo, "git switch -q -c topic && echo topic > README.md && git commit -qam 'feat: topic' && git switch -q main && echo main > README.md && git commit -qam 'feat: main'");
    let r = t.op("merge", json!({ "ref": "topic" })).await;
    assert_eq!(r["conflict"], true);
    let refs = t.refs().await;
    assert_eq!(refs["state"]["op"], "merge");
    assert_eq!(refs["state"]["conflicted"], 1);
    let st = t.status().await;
    assert_eq!(T::names(&st, "conflicted"), vec!["README.md"]);
    let d = rpc(&t.buli, "git.statusDiff", json!({ "spaceId": t.space, "path": "README.md" })).await;
    let ks: Vec<&str> = d.as_array().unwrap().iter().map(|l| l["k"].as_str().unwrap()).collect();
    assert_eq!(ks, vec!["h", "o", "h", "t", "h"]);

    t.op("abort", json!({})).await;
    assert!(t.refs().await["state"].is_null());
    assert_eq!(std::fs::read_to_string(t.repo.join("README.md")).unwrap(), "main\n");

    // Again, resolved this time.
    assert_eq!(t.op("merge", json!({ "ref": "topic" })).await["conflict"], true);
    t.write("README.md", "both\n");
    t.op("stage", json!({ "paths": ["README.md"] })).await;
    t.op("continue", json!({})).await;
    assert!(t.refs().await["state"].is_null());
    let log = t.log().await;
    assert_eq!(log[0]["parents"].as_array().unwrap().len(), 2);
    let show = rpc(&t.buli, "git.show", json!({ "spaceId": t.space, "sha": log[0]["sha"] })).await;
    assert_eq!(show["files"][0]["path"], "README.md", "a merge is shown against its first parent");
    assert!(t.op_err("continue", json!({})).await.contains("Nothing to continue"));
}

#[tokio::test(flavor = "multi_thread")]
async fn cherry_pick_rebase_and_stash() {
    let t = boot().await;
    sh(&t.repo, "git switch -q -c topic && echo a > a.txt && git add a.txt && git commit -qm 'feat: a' && echo b > b.txt && git add b.txt && git commit -qm 'feat: b' && git switch -q main && echo m > m.txt && git add m.txt && git commit -qm 'feat: m'");
    let a = sh(&t.repo, "git rev-parse topic~1").trim().to_string();
    t.op("cherryPick", json!({ "sha": a })).await;
    assert_eq!(t.log().await.iter().filter(|c| c["subject"] == "feat: a").count(), 2);

    t.op("checkout", json!({ "ref": "topic" })).await;
    t.op("rebase", json!({ "onto": "main" })).await;
    let on_topic = sh(&t.repo, "git log --format=%s main..topic");
    assert_eq!(on_topic.trim(), "feat: b", "the cherry-picked commit is dropped by the rebase");

    // Stash by commit, not by index.
    t.write("wip.txt", "wip\n");
    t.op("stashPush", json!({ "message": "wip one" })).await;
    assert!(!t.repo.join("wip.txt").exists());
    let refs = t.refs().await;
    let stash = refs["stashes"][0].clone();
    assert!(stash["message"].as_str().unwrap().contains("wip one"));
    assert!(t.op_err("stashPush", json!({})).await.contains("No local changes"));
    // Someone else pushes a stash meanwhile: ours is now stash@{1}.
    sh(&t.repo, "echo other > o.txt && git stash push -q -u -m other");
    t.op("stashApply", json!({ "sha": stash["sha"] })).await;
    assert!(t.repo.join("wip.txt").exists());
    t.op("stashDrop", json!({ "sha": stash["sha"] })).await;
    let left = t.refs().await["stashes"].clone();
    assert_eq!(left.as_array().unwrap().len(), 1);
    assert!(left[0]["message"].as_str().unwrap().contains("other"));
    assert!(t.op_err("stashDrop", json!({ "sha": stash["sha"] })).await.contains("no longer exists"));
}

#[tokio::test(flavor = "multi_thread")]
async fn worktrees_are_tied_to_sessions() {
    let t = boot().await;
    let sid = rpc(&t.buli, "session.create", json!({ "sectionId": t.section, "title": "Email link", "workspace": "worktree", "branch": "john/email", "base": "main" })).await["id"].as_str().unwrap().to_string();
    let wt = PathBuf::from(t.buli.session(&sid).unwrap()["worktreePath"].as_str().unwrap());
    let orphan = t.repo.parent().unwrap().join("orphan");
    sh(&t.repo, &format!("git worktree add -q -b scratch {}", orphan.display()));

    let refs = t.refs().await;
    let wts = refs["worktrees"].as_array().unwrap();
    assert_eq!(wts.len(), 3);
    assert_eq!(wts[0]["main"], true);
    assert_eq!(wts[0]["current"], true);
    let mine = wts.iter().find(|w| w["branch"] == "john/email").unwrap();
    assert_eq!(mine["sessionId"], sid.as_str());
    assert_eq!(mine["owned"], true);
    assert_eq!(mine["running"], false);
    let lone = wts.iter().find(|w| w["branch"] == "scratch").unwrap();
    assert!(lone["sessionId"].is_null());
    let b = refs["branches"].as_array().unwrap().iter().find(|b| b["name"] == "john/email").unwrap().clone();
    assert!(b["worktree"].as_str().is_some());

    t.buli.store.exec("UPDATE sessions SET status = 'running' WHERE id = ?", &[json!(sid)]).unwrap();
    let refs = t.refs().await;
    assert_eq!(refs["worktrees"].as_array().unwrap().iter().find(|w| w["branch"] == "john/email").unwrap()["running"], true);

    // Operations run in the chosen working copy.
    std::fs::write(wt.join("note.md"), "hi\n").unwrap();
    t.op_in(&wt, "stage", json!({ "paths": ["note.md"] })).await;
    t.op_in(&wt, "commit", json!({ "message": "docs: note" })).await;
    assert_eq!(sh(&wt, "git log -1 --format=%s").trim(), "docs: note");
    assert_eq!(sh(&t.repo, "git log -1 --format=%s").trim(), "chore: init", "the main checkout is untouched");
    let r = rpc(&t.buli, "git.refs", json!({ "spaceId": t.space, "checkout": wt })).await;
    assert_eq!(r["head"]["branch"], "john/email");
    assert!(rpc_err(&t.buli, "git.status", json!({ "spaceId": t.space, "checkout": "/tmp" })).await.contains("not a checkout"));

    // A session's worktree cannot be removed from Git Tree; an orphan one can.
    assert!(t.op_err("worktreeRemove", json!({ "path": wt })).await.contains("belongs to a session"));
    assert!(t.op_err("worktreeRemove", json!({ "path": t.repo })).await.contains("main checkout"));
    t.op("worktreeRemove", json!({ "path": orphan })).await;
    assert!(!orphan.exists());
    assert_eq!(t.refs().await["worktrees"].as_array().unwrap().len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn deleting_branches_and_worktrees_asks_twice_when_work_would_be_lost() {
    let t = boot().await;
    let plan = |b: Option<&str>, w: Option<&Path>| {
        let buli = &t.buli;
        let space = t.space.clone();
        let (b, w) = (b.map(String::from), w.map(|p| p.to_string_lossy().to_string()));
        async move { rpc(buli, "git.deletePlan", json!({ "spaceId": space, "branch": b, "worktree": w })).await }
    };

    // A merged branch with no worktree: nothing to lose, deleted at once.
    sh(&t.repo, "git branch merged");
    let p = plan(Some("merged"), None).await;
    assert_eq!(p["risky"], false);
    assert_eq!(p["branch"]["mergedInto"], "main");
    assert!(p["worktree"].is_null());
    assert!(t.op("delete", json!({ "branch": "merged" })).await.get("needsConfirm").is_none());
    assert!(!sh(&t.repo, "git branch").contains("merged"));

    // A worktree with an unmerged commit and an uncommitted file: both reported, confirmation needed.
    let wt = t.repo.parent().unwrap().join("wt");
    sh(&t.repo, &format!("git worktree add -q -b feat/wip {}", wt.display()));
    std::fs::write(wt.join("a.md"), "a\n").unwrap();
    sh(&wt, "git add a.md && git commit -q -m 'feat: a'");
    std::fs::write(wt.join("draft.md"), "draft\n").unwrap();
    let p = plan(Some("feat/wip"), None).await;
    assert_eq!(p["risky"], true);
    assert_eq!(p["branch"]["onlyHere"], 1);
    assert!(p["branch"]["mergedInto"].is_null());
    assert_eq!(p["worktree"]["dirty"], 1);
    assert_eq!(p["worktree"]["files"][0], "draft.md");
    assert_eq!(p["worktree"]["path"], wt.canonicalize().unwrap().to_string_lossy().as_ref());

    // The branch alone cannot go while a worktree has it checked out.
    assert!(t.op_err("delete", json!({ "branch": "feat/wip" })).await.contains("Delete the worktree with it"));
    let r = t.op("delete", json!({ "branch": "feat/wip", "worktree": wt })).await;
    assert_eq!(r["needsConfirm"], true);
    assert!(wt.exists(), "nothing is deleted before the second confirmation");
    t.op("delete", json!({ "branch": "feat/wip", "worktree": wt, "force": true })).await;
    assert!(!wt.exists());
    assert!(!sh(&t.repo, "git branch").contains("feat/wip"));

    // The worktree alone keeps its branch; the main checkout and its branch are refused.
    let wt2 = t.repo.parent().unwrap().join("wt2");
    sh(&t.repo, &format!("git worktree add -q -b keep {}", wt2.display()));
    t.op("delete", json!({ "worktree": wt2 })).await;
    assert!(!wt2.exists());
    assert!(sh(&t.repo, "git branch").contains("keep"));
    assert!(t.op_err("delete", json!({ "worktree": t.repo })).await.contains("main checkout cannot"));
    assert!(t.op_err("delete", json!({ "branch": "main" })).await.contains("Check out another branch"));

    // A session's worktree can go too: the session is closed, read-only.
    let sid = rpc(&t.buli, "session.create", json!({ "sectionId": t.section, "title": "Email", "workspace": "worktree", "branch": "john/email", "base": "main" })).await["id"].as_str().unwrap().to_string();
    let swt = PathBuf::from(t.buli.session(&sid).unwrap()["worktreePath"].as_str().unwrap());
    assert_eq!(plan(None, Some(&swt)).await["worktree"]["sessionId"], sid.as_str());
    t.buli.store.exec("UPDATE sessions SET status = 'running' WHERE id = ?", &[json!(sid)]).unwrap();
    assert!(t.op_err("delete", json!({ "worktree": swt })).await.contains("Stop the session"));
    t.buli.store.exec("UPDATE sessions SET status = 'idle' WHERE id = ?", &[json!(sid)]).unwrap();
    t.op("delete", json!({ "branch": "john/email", "worktree": swt })).await;
    assert!(!swt.exists());
    let s = t.buli.session(&sid).unwrap();
    assert_eq!(s["status"], "done");
    assert!(!s["worktreeRemovedAt"].is_null());
}

#[tokio::test(flavor = "multi_thread")]
async fn suggests_a_short_commit_message_without_secrets() {
    let t = boot().await;
    assert_eq!(rpc_err(&t.buli, "git.suggestMessage", json!({ "spaceId": t.space })).await, "Stage files first");

    t.write("src/feature.ts", "export const feature = true;\n");
    t.write(".env", "API_KEY=super-secret-value\n");
    t.op("stage", json!({ "paths": ["src/feature.ts", ".env"] })).await;
    let r = rpc(&t.buli, "git.suggestMessage", json!({ "spaceId": t.space })).await;
    assert_eq!(r["message"], "feat(git): update staged files", "first line, no fences, no trailing period");
    assert_eq!(r["omitted"], json!([".env"]));
    let prompt = std::fs::read_to_string(prompt_dump()).unwrap();
    assert!(prompt.contains("export const feature = true;"));
    assert!(prompt.contains(".env (file omitted)"));
    assert!(!prompt.contains("super-secret-value"), "secrets never reach the model");
    assert!(prompt.contains("chore: init"), "recent subjects are given as a style reference");

    // The model failing is reported, not swallowed.
    t.write("src/fail.ts", "// [[fail]]\n");
    t.op("stage", json!({ "paths": ["src/fail.ts"] })).await;
    assert!(rpc_err(&t.buli, "git.suggestMessage", json!({ "spaceId": t.space })).await.contains("Not logged in"));
}

#[tokio::test(flavor = "multi_thread")]
async fn watcher_reports_outside_changes() {
    let t = boot().await;
    let mut rx = t.buli.bus.subscribe();
    rpc(&t.buli, "git.watch", json!({ "spaceId": t.space })).await;
    rpc(&t.buli, "git.watch", json!({ "spaceId": t.space })).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    sh(&t.repo, "echo x > x.txt && git add x.txt && git commit -qm 'feat: from a terminal'");
    let got = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let e = rx.recv().await.unwrap();
            if e["type"] == "git" && e["spaceId"] == t.space.as_str() {
                return e;
            }
        }
    })
    .await
    .expect("a git event after an outside commit");
    assert_eq!(got["scope"], "refs");

    // Two views opened it, so it stops only after both close.
    rpc(&t.buli, "git.unwatch", json!({ "spaceId": t.space })).await;
    assert!(buli_daemon::modules::git_tree::watch::is_watching(&t.space));
    rpc(&t.buli, "git.unwatch", json!({ "spaceId": t.space })).await;
    assert!(!buli_daemon::modules::git_tree::watch::is_watching(&t.space));
}
