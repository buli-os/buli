//! "Notes" through the daemon's RPC surface: a project's to-dos and notes, and the link a
//! to-do keeps to the session it was sent to.

use buli_daemon::{api::dispatch, Config, Core, Buli};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

struct T {
    buli: Core,
    project: String,
    /// A section of the project's Development space.
    section: String,
    _dir: tempfile::TempDir,
}

async fn rpc(buli: &Core, method: &str, params: Value) -> Value {
    dispatch(buli, method, &params).await.unwrap_or_else(|e| panic!("{method} failed: {e}"))
}

async fn rpc_err(buli: &Core, method: &str, params: Value) -> String {
    dispatch(buli, method, &params).await.err().map(|e| e.to_string()).unwrap_or_else(|| panic!("{method} should have failed"))
}

fn make_repo(root: &Path, name: &str) -> PathBuf {
    let repo = root.join(name);
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("README.md"), "# Demo\n").unwrap();
    let out = std::process::Command::new("sh").arg("-c").arg("git init -q -b main && git config user.email t@t.t && git config user.name T && git add -A && git commit -q -m init").current_dir(&repo).output().unwrap();
    assert!(out.status.success());
    repo.canonicalize().unwrap()
}

/// A project with a Development space; returns (project, first section of the space).
async fn project(buli: &Core, root: &Path, name: &str) -> (String, String) {
    let repo = make_repo(root, name);
    let project = rpc(buli, "project.create", json!({ "name": name })).await["id"].as_str().unwrap().to_string();
    let space = rpc(buli, "space.create", json!({ "projectId": project, "name": "App", "kind": "dev", "repoPath": repo })).await["id"].as_str().unwrap().to_string();
    let snap = rpc(buli, "snapshot", json!({})).await;
    let section = snap["sections"].as_array().unwrap().iter().find(|s| s["familyId"] == space.as_str()).expect("a dev space starts with a section")["id"].as_str().unwrap().to_string();
    (project, section)
}

async fn boot() -> T {
    let dir = tempfile::tempdir().unwrap();
    let buli = Buli::open(&dir.path().join("data"), Config { token: "test-token".into(), claude_bin: Some("/usr/bin/true".into()), idle_secs: 900 }).unwrap();
    let (project, section) = project(&buli, dir.path(), "Demo").await;
    T { buli, project, section, _dir: dir }
}

async fn data(buli: &Core) -> Value {
    rpc(buli, "snapshot", json!({})).await["modules"]["todos"].clone()
}

async fn add(t: &T, text: &str) -> String {
    rpc(&t.buli, "todo.create", json!({ "projectId": t.project, "text": text })).await["id"].as_str().unwrap().to_string()
}

fn find<'a>(list: &'a Value, id: &str) -> &'a Value {
    list.as_array().unwrap().iter().find(|x| x["id"] == id).unwrap_or_else(|| panic!("{id} not in {list}"))
}

#[tokio::test]
async fn a_todo_is_written_checked_reopened_and_deleted() {
    let t = boot().await;
    assert_eq!(data(&t.buli).await, json!({ "todos": [], "notes": [] }));

    let first = add(&t, "  Daily backup  ").await;
    let second = add(&t, "Redo the demo video").await;
    let d = data(&t.buli).await;
    // The newest first; the text is trimmed.
    assert_eq!(d["todos"].as_array().unwrap().iter().map(|x| x["text"].as_str().unwrap()).collect::<Vec<_>>(), ["Redo the demo video", "Daily backup"]);
    let row = find(&d["todos"], &first);
    assert_eq!(row["projectId"], t.project.as_str());
    assert!(row["doneAt"].is_null() && row["sessionId"].is_null());

    rpc(&t.buli, "todo.update", json!({ "id": first, "text": "Daily backup, with a restore screen" })).await;
    rpc(&t.buli, "todo.update", json!({ "id": first, "done": true })).await;
    let d = data(&t.buli).await;
    let done_at = find(&d["todos"], &first)["doneAt"].as_i64().expect("checked");
    assert_eq!(find(&d["todos"], &first)["text"], "Daily backup, with a restore screen");
    assert!(find(&d["todos"], &second)["doneAt"].is_null());
    // Checked twice: the date of the first time stays.
    rpc(&t.buli, "todo.update", json!({ "id": first, "done": true })).await;
    assert_eq!(find(&data(&t.buli).await["todos"], &first)["doneAt"], done_at);

    rpc(&t.buli, "todo.update", json!({ "id": first, "done": false })).await;
    assert!(find(&data(&t.buli).await["todos"], &first)["doneAt"].is_null());

    rpc(&t.buli, "todo.delete", json!({ "id": first })).await;
    assert_eq!(data(&t.buli).await["todos"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_todo_needs_text_and_a_project() {
    let t = boot().await;
    assert_eq!(rpc_err(&t.buli, "todo.create", json!({ "projectId": t.project, "text": "   " })).await, "A to-do needs some text");
    assert_eq!(rpc_err(&t.buli, "todo.create", json!({ "projectId": "prj_nope", "text": "x" })).await, "Project not found");
    let id = add(&t, "Keep me").await;
    assert_eq!(rpc_err(&t.buli, "todo.update", json!({ "id": id, "text": "" })).await, "A to-do needs some text");
    assert_eq!(find(&data(&t.buli).await["todos"], &id)["text"], "Keep me");
    assert_eq!(rpc_err(&t.buli, "todo.update", json!({ "id": "todo_nope", "done": true })).await, "To-do not found");
}

#[tokio::test]
async fn a_note_is_written_edited_and_deleted() {
    let t = boot().await;
    let id = rpc(&t.buli, "note.create", json!({ "projectId": t.project, "title": " Features to add " })).await["id"].as_str().unwrap().to_string();
    let empty = rpc(&t.buli, "note.create", json!({ "projectId": t.project })).await["id"].as_str().unwrap().to_string();
    let d = data(&t.buli).await;
    assert_eq!(find(&d["notes"], &id)["title"], "Features to add");
    assert_eq!(find(&d["notes"], &id)["body"], "");
    assert_eq!(find(&d["notes"], &empty)["title"], "");
    let created = find(&d["notes"], &id)["updatedAt"].as_i64().unwrap();

    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    // The body is kept as typed, line breaks and trailing spaces included.
    rpc(&t.buli, "note.update", json!({ "id": id, "body": "## Candidates\n- Mail loops\n" })).await;
    let d = data(&t.buli).await;
    let note = find(&d["notes"], &id);
    assert_eq!(note["title"], "Features to add");
    assert_eq!(note["body"], "## Candidates\n- Mail loops\n");
    assert!(note["updatedAt"].as_i64().unwrap() > created);
    // The note edited last comes first.
    assert_eq!(d["notes"][0]["id"], id.as_str());

    assert_eq!(rpc_err(&t.buli, "note.update", json!({ "id": "note_nope", "body": "x" })).await, "Note not found");
    rpc(&t.buli, "note.delete", json!({ "id": id })).await;
    rpc(&t.buli, "note.delete", json!({ "id": empty })).await;
    assert_eq!(data(&t.buli).await["notes"], json!([]));
}

#[tokio::test]
async fn a_todo_sent_to_a_session_links_to_it_until_the_session_is_deleted() {
    let t = boot().await;
    let todo = add(&t, "Daily backup").await;
    let other = add(&t, "Untouched").await;

    let first = rpc(&t.buli, "session.create", json!({ "sectionId": t.section, "title": "Daily backup", "workspace": "local", "todoId": todo })).await["id"].as_str().unwrap().to_string();
    let d = data(&t.buli).await;
    assert_eq!(find(&d["todos"], &todo)["sessionId"], first.as_str());
    assert!(find(&d["todos"], &other)["sessionId"].is_null());
    // Sending it does not check it.
    assert!(find(&d["todos"], &todo)["doneAt"].is_null());

    // Sent again: the link follows the latest session.
    let second = rpc(&t.buli, "session.create", json!({ "sectionId": t.section, "title": "Daily backup, again", "workspace": "local", "todoId": todo })).await["id"].as_str().unwrap().to_string();
    assert_eq!(find(&data(&t.buli).await["todos"], &todo)["sessionId"], second.as_str());

    // The session goes, the to-do stays without its link.
    rpc(&t.buli, "session.delete", json!({ "id": second })).await;
    let d = data(&t.buli).await;
    assert!(find(&d["todos"], &todo)["sessionId"].is_null());
    assert_eq!(find(&d["todos"], &todo)["text"], "Daily backup");
}

#[tokio::test]
async fn a_todo_cannot_start_a_session_in_another_project() {
    let t = boot().await;
    let (_, elsewhere) = project(&t.buli, t._dir.path(), "Other").await;
    let todo = add(&t, "Daily backup").await;

    let before = rpc(&t.buli, "snapshot", json!({})).await["sessions"].as_array().unwrap().len();
    assert_eq!(rpc_err(&t.buli, "session.create", json!({ "sectionId": elsewhere, "workspace": "local", "todoId": todo })).await, "This to-do belongs to another project");
    assert_eq!(rpc_err(&t.buli, "session.create", json!({ "sectionId": t.section, "workspace": "local", "todoId": "todo_nope" })).await, "To-do not found");
    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    assert_eq!(snap["sessions"].as_array().unwrap().len(), before, "no session was created");
    assert!(find(&snap["modules"]["todos"]["todos"], &todo)["sessionId"].is_null());
}

#[tokio::test]
async fn todos_and_notes_belong_to_their_project_and_go_with_it() {
    let t = boot().await;
    let (other, _) = project(&t.buli, t._dir.path(), "Other").await;
    add(&t, "Mine").await;
    rpc(&t.buli, "note.create", json!({ "projectId": t.project, "title": "Mine" })).await;
    let theirs = rpc(&t.buli, "todo.create", json!({ "projectId": other, "text": "Theirs" })).await["id"].as_str().unwrap().to_string();
    rpc(&t.buli, "note.create", json!({ "projectId": other, "title": "Theirs" })).await;
    assert_eq!(find(&data(&t.buli).await["todos"], &theirs)["projectId"], other.as_str());

    rpc(&t.buli, "project.delete", json!({ "id": other })).await;
    let d = data(&t.buli).await;
    assert_eq!(d["todos"].as_array().unwrap().iter().map(|x| x["text"].as_str().unwrap()).collect::<Vec<_>>(), ["Mine"]);
    assert_eq!(d["notes"].as_array().unwrap().iter().map(|x| x["title"].as_str().unwrap()).collect::<Vec<_>>(), ["Mine"]);
}

#[tokio::test]
async fn turned_off_the_module_refuses_its_calls_and_keeps_its_data() {
    let t = boot().await;
    let todo = add(&t, "Daily backup").await;

    rpc(&t.buli, "settings.set", json!({ "key": "modules", "value": { "todos": false } })).await;
    assert_eq!(rpc_err(&t.buli, "todo.create", json!({ "projectId": t.project, "text": "x" })).await, "The Notes module is turned off. Turn it on in Settings → Modules.");
    assert!(rpc_err(&t.buli, "note.create", json!({ "projectId": t.project })).await.contains("turned off"));
    assert!(rpc(&t.buli, "snapshot", json!({})).await["modules"]["todos"].is_null());
    // Sessions are still created; a to-do id left in the request is ignored.
    rpc(&t.buli, "session.create", json!({ "sectionId": t.section, "workspace": "local", "todoId": todo })).await;

    rpc(&t.buli, "settings.set", json!({ "key": "modules", "value": { "todos": true } })).await;
    let d = data(&t.buli).await;
    assert_eq!(find(&d["todos"], &todo)["text"], "Daily backup");
    assert!(find(&d["todos"], &todo)["sessionId"].is_null());
}
