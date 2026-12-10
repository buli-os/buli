//! Issues & feedback: the tickets of a space, their labels, and the sync with Sentry.

pub mod tickets;

use crate::api::need;
use crate::modules::{nothing_to_stop, Module, RpcFuture};
use crate::util::str_of;
use crate::{Core, Buli};
use anyhow::{bail, Result};
use serde_json::{json, Value};

pub static MODULE: Module = Module {
    id: "issues",
    name: "Issues & feedback",
    default_on: false,
    methods: &["ticket.create", "ticket.update", "ticket.delete", "ticket.get", "ticket.sync", "ticket.setLabels", "label.create", "label.update", "label.delete"],
    rpc,
    snapshot: snapshot,
    before_session_create: before_session_create,
    on_session_created: on_session_created,
    on_disable: nothing_to_stop,
};

fn rpc<'a>(buli: &'a Core, method: &'a str, p: &'a Value) -> RpcFuture<'a> {
    Box::pin(dispatch(buli, method, p))
}

async fn dispatch(buli: &Core, method: &str, p: &Value) -> Result<Value> {
    Ok(match method {
        "ticket.create" => buli.ticket_create(p)?,
        "ticket.update" => { buli.ticket_update(p)?; json!({}) }
        "ticket.delete" => { buli.ticket_delete(need(p, "id")?)?; json!({}) }
        "ticket.get" => buli.ticket_get(need(p, "id")?).await?,
        "ticket.sync" => buli.ticket_sync(need(p, "spaceId")?).await?,
        "ticket.setLabels" => {
            let labels: Vec<&str> = p["labelIds"].as_array().map(|a| a.iter().filter_map(|v| v.as_str()).collect()).unwrap_or_default();
            buli.ticket_set_labels(need(p, "id")?, &labels)?;
            json!({})
        }
        "label.create" => buli.label_create(p)?,
        "label.update" => { buli.label_update(p)?; json!({}) }
        "label.delete" => { buli.label_delete(need(p, "id")?)?; json!({}) }
        other => bail!("Unknown method: {other}"),
    })
}

fn snapshot(buli: &Buli) -> Result<Option<Value>> {
    Ok(Some(json!({ "tickets": buli.tickets_list()?, "labels": buli.labels_list()? })))
}

/// A session started from a ticket: the ticket must belong to the space.
fn before_session_create(buli: &Buli, space_id: &str, params: &Value) -> Result<()> {
    match str_of(params, "ticketId") {
        Some(t) => buli.ticket_for_session(t, space_id),
        None => Ok(()),
    }
}

fn on_session_created(buli: &Buli, session_id: &str, params: &Value) -> Result<()> {
    match str_of(params, "ticketId") {
        Some(t) => buli.ticket_link_session(t, session_id),
        None => Ok(()),
    }
}
