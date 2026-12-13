//! The project brain through the daemon: what a session's prompt gets, the curator's pass after a
//! conversation (with the scripted `fake-claude.mjs` as curator), and the changes made by hand.

use buli_daemon::{api::dispatch, Config, Core, Buli};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

fn fake_bin() -> String {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fake-claude.mjs");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755));
    }
    p.to_string_lossy().to_string()
}

fn init_env() {
    static ONCE: OnceLock<tempfile::TempDir> = OnceLock::new();
    let d = ONCE.get_or_init(|| tempfile::tempdir().unwrap());
    // SAFETY: set once, before any test spawns a child process that reads it.
    unsafe {
        std::env::set_var("BULI_CLAUDE_PROJECTS_DIR", d.path());
        std::env::set_var("BULI_NO_OPEN", "1");
        std::env::set_var("FAKE_CLAUDE_DELAY", "5");
    }
}

struct T {
    buli: Core,
    project: String,
    section: String,
    _dir: tempfile::TempDir,
}

async fn boot() -> T {
    init_env();
    let dir = tempfile::tempdir().unwrap();
    let buli = Buli::open(&dir.path().join("data"), Config { token: "t".into(), claude_bin: Some(fake_bin()), idle_secs: 900 }).unwrap();
    buli.store.set_setting("permissionMode", &json!("auto")).unwrap();
    buli_daemon::server::serve(buli.clone(), 0).await.unwrap();
    let p = rpc(&buli, "project.create", json!({ "name": "Acme", "spaces": [{ "name": "Strategy", "kind": "general" }] })).await;
    let space = p["firstSpaceId"].as_str().unwrap().to_string();
    let snap = rpc(&buli, "snapshot", json!({})).await;
    let section = snap["sections"].as_array().unwrap().iter().find(|s| s["familyId"] == space.as_str()).unwrap()["id"].as_str().unwrap().to_string();
    T { project: p["id"].as_str().unwrap().to_string(), buli, section, _dir: dir }
}

async fn rpc(buli: &Core, method: &str, params: Value) -> Value {
    dispatch(buli, method, &params).await.unwrap_or_else(|e| panic!("{method} failed: {e}"))
}

async fn rpc_err(buli: &Core, method: &str, params: Value) -> String {
    dispatch(buli, method, &params).await.err().map(|e| e.to_string()).unwrap_or_else(|| panic!("{method} should have failed"))
}

async fn wait_for(what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..400 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for: {what}");
}

fn turn_done(buli: &Core, sid: &str) -> bool {
    buli.store.scalar_i64("SELECT COUNT(*) FROM turns WHERE session_id = ? AND status = 'running'", &[json!(sid)]).unwrap() == 0
        && buli.store.scalar_i64("SELECT COUNT(*) FROM turns WHERE session_id = ?", &[json!(sid)]).unwrap() > 0
}

async fn talk(t: &T, title: &str, text: &str) -> String {
    let sid = rpc(&t.buli, "session.create", json!({ "sectionId": t.section, "title": title })).await["id"].as_str().unwrap().to_string();
    rpc(&t.buli, "session.send", json!({ "id": sid, "text": text })).await;
    wait_for("turn end", || turn_done(&t.buli, &sid)).await;
    sid
}

fn entry(t: &T) -> String {
    std::fs::read_to_string(t.buli.brain_dir(&t.project).join("BRAIN.md")).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_conversation_feeds_the_brain_and_can_be_reverted() {
    let t = boot().await;
    let sid = talk(&t, "Release", "remember: we ship on Fridays").await;

    // The turn's end schedules the pass a few minutes later; the session's prompt already has the brain.
    let due = t.buli.store.scalar_i64("SELECT COALESCE(brain_due_at, 0) FROM sessions WHERE id = ?", &[json!(sid)]).unwrap();
    assert!(due > buli_daemon::util::now_ms() + 60_000, "pass is due after the quiet delay");
    let (prompt, dir) = t.buli.brain_prompt(&t.buli.session(&sid).unwrap()).expect("brain in the prompt");
    assert!(prompt.contains("# Acme") && dir.join(".git").exists());

    let u = t.buli.brain_curate(&sid).await.unwrap().expect("an update");
    assert_eq!(u["summary"], "Remembered we ship on Fridays");
    assert_eq!(u["files"][0]["path"], "BRAIN.md");
    assert!(entry(&t).contains("- we ship on Fridays"));
    let chip = t.buli.journal_list(&sid, 0).unwrap().into_iter().find(|r| r["kind"] == "brain").expect("brain chip");
    assert_eq!(chip["payload"]["updateId"], u["id"]);

    // Nothing new since: a second pass changes nothing and adds no chip.
    assert!(t.buli.brain_curate(&sid).await.unwrap().is_none());

    let d = rpc(&t.buli, "brain.diff", json!({ "id": u["id"] })).await;
    assert!(d["files"][0]["lines"].as_array().unwrap().iter().any(|l| l["k"] == "a" && l["s"] == "- we ship on Fridays"));

    rpc(&t.buli, "brain.revert", json!({ "id": u["id"] })).await;
    assert!(!entry(&t).contains("Fridays"));
    let chip = t.buli.journal_list(&sid, 0).unwrap().into_iter().find(|r| r["kind"] == "brain").unwrap();
    assert_eq!(chip["payload"]["status"], "reverted");
    let list = rpc(&t.buli, "brain.updates", json!({ "projectId": t.project })).await;
    assert_eq!(list[0]["status"], "reverted");
    assert_eq!(list[0]["sessionTitle"], "Release");
}

#[tokio::test(flavor = "multi_thread")]
async fn small_talk_changes_nothing() {
    let t = boot().await;
    let sid = talk(&t, "Chat", "hello there").await;
    assert!(t.buli.brain_curate(&sid).await.unwrap().is_none());
    assert!(!t.buli.journal_list(&sid, 0).unwrap().iter().any(|r| r["kind"] == "brain"));
    let last = t.buli.session(&sid).unwrap()["lastSeq"].as_i64().unwrap();
    assert_eq!(t.buli.store.scalar_i64("SELECT brain_seq FROM sessions WHERE id = ?", &[json!(sid)]).unwrap(), last);
}

#[tokio::test(flavor = "multi_thread")]
async fn completing_an_update_adds_a_change() {
    let t = boot().await;
    let sid = talk(&t, "Pricing", "remember: Pro costs 12 € a month").await;
    let u = t.buli.brain_curate(&sid).await.unwrap().unwrap();
    let n = t.buli.brain_complete(u["id"].as_str().unwrap(), "Yearly is 120 €").await.unwrap().expect("a new update");
    assert_eq!(n["source"], "complete");
    assert!(entry(&t).contains("- Yearly is 120 €"));
    assert_eq!(t.buli.journal_list(&sid, 0).unwrap().iter().filter(|r| r["kind"] == "brain").count(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn files_by_hand_and_settings() {
    let t = boot().await;
    let g = rpc(&t.buli, "brain.get", json!({ "projectId": t.project })).await;
    let paths: Vec<&str> = g["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
    assert_eq!(paths, ["BRAIN.md", "decisions.md"]);
    assert_eq!(g["config"], json!({ "mode": "auto", "delayMin": 3 }));

    let u = rpc(&t.buli, "brain.write", json!({ "projectId": t.project, "path": "topics/pricing.md", "content": "# Pricing\n" })).await;
    assert_eq!(u["summary"], "Added topics/pricing.md");
    assert_eq!(u["source"], "user");
    // Saving the same text again is not a change.
    assert!(rpc(&t.buli, "brain.write", json!({ "projectId": t.project, "path": "topics/pricing.md", "content": "# Pricing\n" })).await.is_null());
    assert!(rpc_err(&t.buli, "brain.write", json!({ "projectId": t.project, "path": "../escape.md", "content": "x" })).await.contains("inside the brain"));
    assert!(rpc_err(&t.buli, "brain.delete", json!({ "projectId": t.project, "path": "BRAIN.md" })).await.contains("cannot be deleted"));
    rpc(&t.buli, "brain.delete", json!({ "projectId": t.project, "path": "topics/pricing.md" })).await;
    assert!(!t.buli.brain_dir(&t.project).join("topics/pricing.md").exists());

    // Off: sessions get nothing and no pass is scheduled.
    rpc(&t.buli, "brain.config", json!({ "projectId": t.project, "mode": "off" })).await;
    let sid = talk(&t, "Quiet", "remember: nothing").await;
    assert!(t.buli.brain_prompt(&t.buli.session(&sid).unwrap()).is_none());
    assert_eq!(t.buli.store.scalar_i64("SELECT COUNT(*) FROM sessions WHERE id = ? AND brain_due_at IS NOT NULL", &[json!(sid)]).unwrap(), 0);
    assert!(t.buli.brain_curate(&sid).await.unwrap().is_none());

    // Deleting the project deletes its brain.
    rpc(&t.buli, "project.create", json!({ "name": "Other", "spaces": [{ "name": "S", "kind": "general" }] })).await;
    let dir = t.buli.brain_dir(&t.project);
    rpc(&t.buli, "project.delete", json!({ "id": t.project })).await;
    assert!(!dir.exists());
}
