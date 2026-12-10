//! Git Tree: the commit graph, branches and worktrees of a space, and the operations on them.

pub mod view;
pub mod watch;

use crate::api::need;
use crate::modules::{no_session_hook, no_snapshot, Module, RpcFuture};
use crate::util::str_of;
use crate::{Core, Buli};
use anyhow::{bail, Result};
use serde_json::{json, Value};

pub static MODULE: Module = Module {
    id: "git",
    name: "Git Tree",
    default_on: true,
    methods: &["git.refs", "git.log", "git.show", "git.showDiff", "git.tree", "git.blob", "git.status", "git.statusDiff", "git.deletePlan", "git.op", "git.suggestMessage", "git.watch", "git.unwatch"],
    rpc,
    snapshot: no_snapshot,
    before_session_create: no_session_hook,
    on_session_created: no_session_hook,
    on_disable: on_disable,
};

fn rpc<'a>(buli: &'a Core, method: &'a str, p: &'a Value) -> RpcFuture<'a> {
    Box::pin(dispatch(buli, method, p))
}

async fn dispatch(buli: &Core, method: &str, p: &Value) -> Result<Value> {
    Ok(match method {
        "git.refs" => buli.git_refs(need(p, "spaceId")?, str_of(p, "checkout")).await?,
        "git.log" => buli.git_log(need(p, "spaceId")?, str_of(p, "checkout"), p["skip"].as_u64().unwrap_or(0) as usize, p["limit"].as_u64().unwrap_or(300) as usize, str_of(p, "q")).await?,
        "git.show" => buli.git_show(need(p, "spaceId")?, need(p, "sha")?).await?,
        "git.showDiff" => buli.git_show_diff(need(p, "spaceId")?, need(p, "sha")?, need(p, "path")?).await?,
        "git.tree" => buli.git_tree(need(p, "spaceId")?, need(p, "sha")?).await?,
        "git.blob" => buli.git_blob(need(p, "spaceId")?, need(p, "sha")?, need(p, "path")?).await?,
        "git.status" => buli.git_status(need(p, "spaceId")?, str_of(p, "checkout")).await?,
        "git.statusDiff" => buli.git_status_diff(need(p, "spaceId")?, str_of(p, "checkout"), need(p, "path")?, p["staged"] == true).await?,
        "git.deletePlan" => buli.git_delete_plan(need(p, "spaceId")?, str_of(p, "branch"), str_of(p, "worktree")).await?,
        "git.op" => buli.git_op(need(p, "spaceId")?, p).await?,
        "git.suggestMessage" => buli.git_suggest_message(need(p, "spaceId")?, str_of(p, "checkout"), p["amend"] == true).await?,
        "git.watch" => { buli.git_watch(need(p, "spaceId")?).await?; json!({}) }
        "git.unwatch" => { buli.git_unwatch(need(p, "spaceId")?); json!({}) }
        other => bail!("Unknown method: {other}"),
    })
}

fn on_disable(_: &Buli) {
    watch::unwatch_all();
}
