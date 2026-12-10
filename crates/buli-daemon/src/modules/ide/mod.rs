//! IDE: browse, search and edit the files of a space, with a chat next to the code.

mod chat;
mod files;

use crate::api::need;
use crate::modules::{no_session_hook, nothing_to_stop, Module, RpcFuture};
use crate::{Core, Buli};
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};

pub static MODULE: Module = Module {
    id: "ide",
    name: "IDE",
    default_on: true,
    methods: &["files.checkouts", "files.search", "files.write", "files.switchCheck", "files.switch", "ide.chatCreate"],
    rpc,
    snapshot: snapshot,
    before_session_create: no_session_hook,
    on_session_created: no_session_hook,
    on_disable: nothing_to_stop,
};

fn rpc<'a>(buli: &'a Core, method: &'a str, p: &'a Value) -> RpcFuture<'a> {
    Box::pin(dispatch(buli, method, p))
}

async fn dispatch(buli: &Core, method: &str, p: &Value) -> Result<Value> {
    Ok(match method {
        "files.checkouts" => json!(buli.checkouts(need(p, "spaceId")?).await?),
        "files.search" => buli
            .file_search(need(p, "spaceId")?, p["checkoutId"].as_str().unwrap_or("main"), p["query"].as_str().unwrap_or(""), p["case"].as_bool().unwrap_or(false), p["word"].as_bool().unwrap_or(false), p["regex"].as_bool().unwrap_or(false))
            .await?,
        "files.write" => buli
            .file_write(need(p, "spaceId")?, p["checkoutId"].as_str().unwrap_or("main"), need(p, "path")?, p["text"].as_str().ok_or_else(|| anyhow!("text required"))?, p["rev"].as_str(), p["force"].as_bool().unwrap_or(false))
            .await?,
        "files.switchCheck" => buli.switch_check(need(p, "spaceId")?, need(p, "branch")?).await?,
        "files.switch" => buli.switch_branch(need(p, "spaceId")?, need(p, "branch")?).await?,
        "ide.chatCreate" => buli.ide_chat_create(p).await?,
        other => bail!("Unknown method: {other}"),
    })
}

fn snapshot(buli: &Buli) -> Result<Option<Value>> {
    Ok(Some(json!({ "chats": buli.ide_chats()? })))
}
