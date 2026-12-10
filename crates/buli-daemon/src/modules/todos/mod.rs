//! Notes: a project's to-dos and free notes, shared by its spaces. A to-do can be sent to
//! a new session, which it then links to.

use crate::api::need;
use crate::modules::{nothing_to_stop, Module, RpcFuture};
use crate::util::{new_id, now_ms, str_of};
use crate::{Core, Buli};
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};

pub static MODULE: Module = Module {
    id: "todos",
    name: "Notes",
    default_on: true,
    methods: &["todo.create", "todo.update", "todo.delete", "note.create", "note.update", "note.delete"],
    rpc,
    snapshot,
    before_session_create,
    on_session_created,
    on_disable: nothing_to_stop,
};

fn rpc<'a>(buli: &'a Core, method: &'a str, p: &'a Value) -> RpcFuture<'a> {
    Box::pin(dispatch(buli, method, p))
}

async fn dispatch(buli: &Core, method: &str, p: &Value) -> Result<Value> {
    Ok(match method {
        "todo.create" => buli.todo_create(p)?,
        "todo.update" => { buli.todo_update(p)?; json!({}) }
        "todo.delete" => { buli.todo_delete(need(p, "id")?)?; json!({}) }
        "note.create" => buli.note_create(p)?,
        "note.update" => { buli.note_update(p)?; json!({}) }
        "note.delete" => { buli.note_delete(need(p, "id")?)?; json!({}) }
        other => bail!("Unknown method: {other}"),
    })
}

fn snapshot(buli: &Buli) -> Result<Option<Value>> {
    Ok(Some(json!({
        "todos": buli.store.rows("SELECT id, project_id, text, done_at, session_id, created_at FROM todos ORDER BY created_at DESC, id DESC", &[])?,
        "notes": buli.store.rows("SELECT id, project_id, title, body, created_at, updated_at FROM notes ORDER BY updated_at DESC, id DESC", &[])?,
    })))
}

/// A session started from a to-do: the to-do must belong to the project of the space chosen.
fn before_session_create(buli: &Buli, space_id: &str, params: &Value) -> Result<()> {
    let Some(todo_id) = str_of(params, "todoId") else { return Ok(()) };
    if buli.todo(todo_id)?["projectId"] != buli.space(space_id)?["projectId"] {
        bail!("This to-do belongs to another project");
    }
    Ok(())
}

/// The to-do links to the latest session it was sent to.
fn on_session_created(buli: &Buli, session_id: &str, params: &Value) -> Result<()> {
    match str_of(params, "todoId") {
        Some(t) => buli.store.exec("UPDATE todos SET session_id = ? WHERE id = ?", &[json!(session_id), json!(t)]).map(|_| ()),
        None => Ok(()),
    }
}

fn text_of<'a>(p: &'a Value, key: &str, missing: &str) -> Result<&'a str> {
    p[key].as_str().map(str::trim).filter(|t| !t.is_empty()).ok_or_else(|| anyhow!("{missing}"))
}

impl Buli {
    fn todo(&self, id: &str) -> Result<Value> {
        self.store.row("SELECT id, project_id FROM todos WHERE id = ?", &[json!(id)])?.ok_or_else(|| anyhow!("To-do not found"))
    }

    fn project_exists(&self, id: &str) -> Result<()> {
        self.store.row("SELECT id FROM projects WHERE id = ?", &[json!(id)])?.map(|_| ()).ok_or_else(|| anyhow!("Project not found"))
    }

    fn todo_create(&self, p: &Value) -> Result<Value> {
        let project_id = need(p, "projectId")?;
        self.project_exists(project_id)?;
        let text = text_of(p, "text", "A to-do needs some text")?;
        let id = new_id("todo");
        self.store.exec("INSERT INTO todos (id, project_id, text, created_at) VALUES (?, ?, ?, ?)", &[json!(id), json!(project_id), json!(text), json!(now_ms())])?;
        self.changed();
        Ok(json!({ "id": id }))
    }

    /// `text` rewrites it; `done` checks it or opens it again.
    fn todo_update(&self, p: &Value) -> Result<()> {
        let id = need(p, "id")?;
        self.todo(id)?;
        if p.get("text").is_some() {
            self.store.exec("UPDATE todos SET text = ? WHERE id = ?", &[json!(text_of(p, "text", "A to-do needs some text")?), json!(id)])?;
        }
        if let Some(done) = p["done"].as_bool() {
            if done {
                // Checked again while already done: the first date stays.
                self.store.exec("UPDATE todos SET done_at = COALESCE(done_at, ?) WHERE id = ?", &[json!(now_ms()), json!(id)])?;
            } else {
                self.store.exec("UPDATE todos SET done_at = NULL WHERE id = ?", &[json!(id)])?;
            }
        }
        self.changed();
        Ok(())
    }

    fn todo_delete(&self, id: &str) -> Result<()> {
        self.store.exec("DELETE FROM todos WHERE id = ?", &[json!(id)])?;
        self.changed();
        Ok(())
    }

    /// A note may start empty: it is written in its editor.
    fn note_create(&self, p: &Value) -> Result<Value> {
        let project_id = need(p, "projectId")?;
        self.project_exists(project_id)?;
        let id = new_id("note");
        let now = now_ms();
        self.store.exec(
            "INSERT INTO notes (id, project_id, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            &[json!(id), json!(project_id), json!(p["title"].as_str().unwrap_or("").trim()), json!(p["body"].as_str().unwrap_or("")), json!(now), json!(now)],
        )?;
        self.changed();
        Ok(json!({ "id": id }))
    }

    fn note_update(&self, p: &Value) -> Result<()> {
        let id = need(p, "id")?;
        self.store.row("SELECT id FROM notes WHERE id = ?", &[json!(id)])?.ok_or_else(|| anyhow!("Note not found"))?;
        if let Some(title) = p["title"].as_str() {
            self.store.exec("UPDATE notes SET title = ? WHERE id = ?", &[json!(title.trim()), json!(id)])?;
        }
        if let Some(body) = p["body"].as_str() {
            self.store.exec("UPDATE notes SET body = ? WHERE id = ?", &[json!(body), json!(id)])?;
        }
        self.store.exec("UPDATE notes SET updated_at = ? WHERE id = ?", &[json!(now_ms()), json!(id)])?;
        self.changed();
        Ok(())
    }

    fn note_delete(&self, id: &str) -> Result<()> {
        self.store.exec("DELETE FROM notes WHERE id = ?", &[json!(id)])?;
        self.changed();
        Ok(())
    }
}
