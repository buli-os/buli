//! "Issues & feedback": the tickets of a Development space. They come from several sources
//! (Sentry, written by hand), carry labels and a status kept in Buli only, and can start a session.

use crate::integrations::SentryTarget;
use crate::util::{new_id, now_ms, str_of, truncate};
use crate::Buli;
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};

/// Sentry issues fetched per sync. The view says so when the limit is reached.
pub const SYNC_LIMIT: usize = 100;
const SYNC_PERIOD: &str = "30d";
/// How long the details of an issue are served from the cache.
const DETAIL_TTL_MS: i64 = 5 * 60 * 1000;
const STATUSES: [&str; 3] = ["todo", "doing", "done"];

fn ids(v: &Value) -> Value {
    json!(v.as_str().map(|s| s.split(',').filter(|x| !x.is_empty()).collect::<Vec<_>>()).unwrap_or_default())
}

fn ts(v: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(v.as_str()?).ok().map(|d| d.timestamp_millis())
}

impl Buli {
    // ------------------------------------------------------------------ snapshot

    /// Every ticket, without its body (fetched when a ticket is opened).
    pub(super) fn tickets_list(&self) -> Result<Vec<Value>> {
        let mut rows = self.store.rows(
            "SELECT t.id, t.space_id, t.source, t.external_id, t.n, t.title, t.url, t.status, t.status_by_user, t.source_status, t.meta_json, t.created_at, t.updated_at, \
             (SELECT group_concat(label_id) FROM ticket_labels WHERE ticket_id = t.id) AS label_ids, \
             (SELECT group_concat(session_id) FROM ticket_sessions WHERE ticket_id = t.id) AS session_ids \
             FROM tickets t ORDER BY t.updated_at DESC",
            &[],
        )?;
        for r in rows.iter_mut() {
            r["labelIds"] = ids(&r["labelIds"]);
            r["sessionIds"] = ids(&r["sessionIds"]);
        }
        Ok(rows)
    }

    pub(super) fn labels_list(&self) -> Result<Vec<Value>> {
        self.store.rows("SELECT id, project_id, name, color FROM labels ORDER BY name", &[])
    }

    fn ticket(&self, id: &str) -> Result<Value> {
        self.store
            .row(
                "SELECT t.id, t.space_id, t.source, t.external_id, t.title, t.body, t.body_fetched_at, t.status, t.status_by_user, sp.project_id \
                 FROM tickets t JOIN spaces sp ON sp.id = t.space_id WHERE t.id = ?",
                &[json!(id)],
            )?
            .ok_or_else(|| anyhow!("Issue not found"))
    }

    // ------------------------------------------------------------------ manual tickets

    pub(super) fn ticket_create(&self, p: &Value) -> Result<Value> {
        let space_id = str_of(p, "spaceId").ok_or_else(|| anyhow!("spaceId required"))?;
        if self.space(space_id)?["kind"] != "dev" {
            bail!("Issues live in Development spaces");
        }
        let title = str_of(p, "title").map(str::trim).filter(|t| !t.is_empty()).ok_or_else(|| anyhow!("A title is required"))?;
        let id = new_id("tkt");
        let now = now_ms();
        let n = self.store.scalar_i64("SELECT COALESCE(MAX(n), 0) + 1 FROM tickets WHERE space_id = ?", &[json!(space_id)])?;
        self.store.exec(
            "INSERT INTO tickets (id, space_id, source, n, title, body, created_at, updated_at) VALUES (?, ?, 'manual', ?, ?, ?, ?, ?)",
            &[json!(id), json!(space_id), json!(n), json!(title), json!(p["body"].as_str().unwrap_or("").trim()), json!(now), json!(now)],
        )?;
        self.changed();
        Ok(json!({ "id": id }))
    }

    /// Status for any ticket; title and description for the ones written by hand.
    pub(super) fn ticket_update(&self, p: &Value) -> Result<()> {
        let id = str_of(p, "id").ok_or_else(|| anyhow!("id required"))?;
        let t = self.ticket(id)?;
        let manual = t["source"] == "manual";
        if p.get("title").is_some() || p.get("body").is_some() {
            if !manual {
                bail!("This issue comes from Sentry: its title and details are edited there");
            }
            if let Some(title) = p.get("title") {
                let title = title.as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| anyhow!("A title is required"))?;
                self.store.exec("UPDATE tickets SET title = ? WHERE id = ?", &[json!(title), json!(id)])?;
            }
            if let Some(body) = p["body"].as_str() {
                self.store.exec("UPDATE tickets SET body = ? WHERE id = ?", &[json!(body.trim()), json!(id)])?;
            }
            self.store.exec("UPDATE tickets SET updated_at = ? WHERE id = ?", &[json!(now_ms()), json!(id)])?;
        }
        if let Some(status) = str_of(p, "status") {
            if !STATUSES.contains(&status) {
                bail!("Unknown status: {status}");
            }
            // From here on the status is the user's: a sync no longer follows Sentry for this ticket.
            self.store.exec("UPDATE tickets SET status = ?, status_by_user = 1 WHERE id = ?", &[json!(status), json!(id)])?;
        }
        self.changed();
        Ok(())
    }

    pub(super) fn ticket_delete(&self, id: &str) -> Result<()> {
        if self.ticket(id)?["source"] != "manual" {
            bail!("Issues from Sentry cannot be deleted here. Mark it as done instead.");
        }
        self.store.exec("DELETE FROM tickets WHERE id = ?", &[json!(id)])?;
        self.changed();
        Ok(())
    }

    // ------------------------------------------------------------------ labels

    /// Labels are shared by the whole project. Creating one that exists returns it.
    pub(super) fn label_create(&self, p: &Value) -> Result<Value> {
        let project_id = str_of(p, "projectId").ok_or_else(|| anyhow!("projectId required"))?;
        let name = str_of(p, "name").map(str::trim).filter(|n| !n.is_empty()).ok_or_else(|| anyhow!("A label needs a name"))?;
        let name = truncate(name, 40);
        if let Some(existing) = self.store.row("SELECT id FROM labels WHERE project_id = ? AND name = ?", &[json!(project_id), json!(name)])? {
            return Ok(json!({ "id": existing["id"] }));
        }
        let id = new_id("lbl");
        self.store.exec(
            "INSERT INTO labels (id, project_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)",
            &[json!(id), json!(project_id), json!(name), json!(str_of(p, "color").unwrap_or("gray")), json!(now_ms())],
        )?;
        self.changed();
        Ok(json!({ "id": id }))
    }

    pub(super) fn label_update(&self, p: &Value) -> Result<()> {
        let id = str_of(p, "id").ok_or_else(|| anyhow!("id required"))?;
        if let Some(name) = str_of(p, "name").map(str::trim).filter(|n| !n.is_empty()) {
            self.store.exec("UPDATE labels SET name = ? WHERE id = ?", &[json!(truncate(name, 40)), json!(id)]).map_err(|_| anyhow!("Another label already has this name"))?;
        }
        if let Some(color) = str_of(p, "color") {
            self.store.exec("UPDATE labels SET color = ? WHERE id = ?", &[json!(color), json!(id)])?;
        }
        self.changed();
        Ok(())
    }

    pub(super) fn label_delete(&self, id: &str) -> Result<()> {
        self.store.exec("DELETE FROM labels WHERE id = ?", &[json!(id)])?;
        self.changed();
        Ok(())
    }

    pub(super) fn ticket_set_labels(&self, id: &str, label_ids: &[&str]) -> Result<()> {
        let t = self.ticket(id)?;
        self.store.tx(|c| {
            crate::store::exec_on(c, "DELETE FROM ticket_labels WHERE ticket_id = ?", &[json!(id)])?;
            for l in label_ids {
                // Only labels of the ticket's own project.
                crate::store::exec_on(c, "INSERT OR IGNORE INTO ticket_labels (ticket_id, label_id) SELECT ?, id FROM labels WHERE id = ? AND project_id = ?", &[json!(id), json!(l), t["projectId"].clone()])?;
            }
            Ok(())
        })?;
        self.changed();
        Ok(())
    }

    // ------------------------------------------------------------------ sessions

    /// The ticket a new session is about, checked before anything is created.
    pub(super) fn ticket_for_session(&self, ticket_id: &str, space_id: &str) -> Result<()> {
        if self.ticket(ticket_id)?["spaceId"] != space_id {
            bail!("This issue belongs to another space");
        }
        Ok(())
    }

    /// A session was started from the ticket: remember it, and the ticket is now in progress.
    pub(super) fn ticket_link_session(&self, ticket_id: &str, session_id: &str) -> Result<()> {
        self.store.exec("INSERT OR IGNORE INTO ticket_sessions (ticket_id, session_id, created_at) VALUES (?, ?, ?)", &[json!(ticket_id), json!(session_id), json!(now_ms())])?;
        self.store.exec("UPDATE tickets SET status = 'doing', status_by_user = 1 WHERE id = ? AND status = 'todo'", &[json!(ticket_id)])?;
        Ok(())
    }

    // ------------------------------------------------------------------ Sentry

    /// Brings the space's Sentry issues into the list. The copy already there survives a failure.
    pub(super) async fn ticket_sync(&self, space_id: &str) -> Result<Value> {
        let target = self.sentry_for_space(space_id)?.ok_or_else(|| anyhow!("Sentry is not set up for this space"))?;
        match self.ticket_sync_inner(space_id, &target).await {
            Ok(v) => {
                self.store.exec("UPDATE spaces SET tickets_sync_json = ? WHERE id = ?", &[json!(json!({ "at": now_ms(), "capped": v["capped"] }).to_string()), json!(space_id)])?;
                self.changed();
                Ok(v)
            }
            Err(e) => {
                let previous = self.store.row("SELECT tickets_sync_json FROM spaces WHERE id = ?", &[json!(space_id)])?.map(|r| r["ticketsSync"].clone()).unwrap_or(Value::Null);
                let state = json!({ "at": previous["at"], "capped": previous["capped"], "error": e.to_string() });
                self.store.exec("UPDATE spaces SET tickets_sync_json = ? WHERE id = ?", &[json!(state.to_string()), json!(space_id)])?;
                self.changed();
                Err(e)
            }
        }
    }

    async fn ticket_sync_inner(&self, space_id: &str, t: &SentryTarget) -> Result<Value> {
        let open = self.sentry_search(t, "is:unresolved").await?;
        // Also what was resolved lately, so tickets Buli already has can follow.
        let resolved = self.sentry_search(t, "is:resolved").await?;
        let (mut imported, mut updated) = (0, 0);
        let capped = open.len() >= SYNC_LIMIT;
        let mut seen = std::collections::HashSet::new();
        for issue in open.iter().chain(resolved.iter()) {
            let Some(short_id) = str_of(issue, "shortId") else { continue };
            seen.insert(short_id.to_string());
            let is_open = issue["status"] != "resolved";
            let meta = json!({
                "substatus": issue["substatus"],
                "category": issue["issueCategory"],
                "occurrences": issue["occurrences"],
                "users": issue["usersImpacted"],
                "firstSeen": issue["firstSeen"],
                "lastSeen": issue["lastSeen"],
                "culprit": issue["culprit"],
            });
            let title = truncate(str_of(issue, "title").unwrap_or(short_id), 300);
            let last = ts(&issue["lastSeen"]).unwrap_or_else(now_ms);
            let existing = self.store.row("SELECT id, status, status_by_user FROM tickets WHERE space_id = ? AND source = 'sentry' AND external_id = ?", &[json!(space_id), json!(short_id)])?;
            match existing {
                None if is_open => {
                    self.store.exec(
                        "INSERT INTO tickets (id, space_id, source, external_id, title, url, source_status, meta_json, created_at, updated_at) VALUES (?, ?, 'sentry', ?, ?, ?, ?, ?, ?, ?)",
                        &[json!(new_id("tkt")), json!(space_id), json!(short_id), json!(title), issue["url"].clone(), issue["status"].clone(), json!(meta.to_string()), json!(ts(&issue["firstSeen"]).unwrap_or(last)), json!(last)],
                    )?;
                    imported += 1;
                }
                // Resolved before Buli ever saw it: nothing to track.
                None => {}
                Some(row) => {
                    // Until the user sets a status, the ticket follows Sentry: resolved there is done here, a regression reopens it.
                    let status = match (row["statusByUser"] == 1, is_open) {
                        (true, _) => row["status"].as_str().unwrap_or("todo"),
                        (false, true) => "todo",
                        (false, false) => "done",
                    };
                    self.store.exec(
                        "UPDATE tickets SET title = ?, url = ?, source_status = ?, meta_json = ?, status = ?, updated_at = ? WHERE id = ?",
                        &[json!(title), issue["url"].clone(), issue["status"].clone(), json!(meta.to_string()), json!(status), json!(last), row["id"].clone()],
                    )?;
                    updated += 1;
                }
            }
        }
        // Tickets Sentry no longer lists as open: archived or ignored there, or without activity in
        // the period. Untouched ones are closed; the others keep the user's status and say so.
        // A capped answer proves nothing about what it left out, so nothing is closed then.
        let mut closed = 0;
        if !capped {
            let mine = self.store.rows("SELECT id, external_id FROM tickets WHERE space_id = ? AND source = 'sentry' AND COALESCE(source_status, '') NOT IN ('resolved', 'inactive')", &[json!(space_id)])?;
            for row in mine.iter().filter(|r| !r["externalId"].as_str().is_some_and(|id| seen.contains(id))) {
                self.store.exec("UPDATE tickets SET source_status = 'inactive', status = CASE WHEN status_by_user = 0 THEN 'done' ELSE status END WHERE id = ?", &[row["id"].clone()])?;
                closed += 1;
            }
        }
        Ok(json!({ "imported": imported, "updated": updated, "closed": closed, "capped": capped }))
    }

    async fn sentry_search(&self, t: &SentryTarget, query: &str) -> Result<Vec<Value>> {
        // The server's own description of the tool says which arguments it takes.
        let has = |k: &str| t.search_props.is_empty() || t.search_props.iter().any(|p| p == k);
        let mut args = json!({ "organizationSlug": t.org });
        if has("projectSlugOrId") {
            args["projectSlugOrId"] = json!(t.project);
        }
        args[if has("query") { "query" } else { "naturalLanguageQuery" }] = json!(query);
        if has("limit") {
            args["limit"] = json!(SYNC_LIMIT);
        }
        if has("period") {
            args["period"] = json!(SYNC_PERIOD);
        }
        if has("sort") {
            args["sort"] = json!("date");
        }
        if let (true, Some(r)) = (has("regionUrl"), &t.region_url) {
            args["regionUrl"] = json!(r);
        }
        let found = self.sentry_call(&t.integration_id, "search_issues", args).await?;
        found["issues"].as_array().cloned().ok_or_else(|| anyhow!("Sentry answered in a format Buli does not understand (issues)."))
    }

    /// A ticket with its body. For a Sentry issue the details are fetched, then kept a few minutes.
    pub(super) async fn ticket_get(&self, id: &str) -> Result<Value> {
        let t = self.ticket(id)?;
        let mut out = json!({ "id": id, "body": t["body"], "bodyFetchedAt": t["bodyFetchedAt"] });
        let stale = t["bodyFetchedAt"].as_i64().is_none_or(|at| now_ms() - at > DETAIL_TTL_MS);
        if t["source"] != "sentry" || !stale {
            return Ok(out);
        }
        let Some(target) = self.sentry_for_space(t["spaceId"].as_str().unwrap_or_default())? else { return Ok(out) };
        let mut args = json!({ "organizationSlug": target.org, "issueId": t["externalId"] });
        if let Some(r) = &target.region_url {
            args["regionUrl"] = json!(r);
        }
        match self.sentry_call(&target.integration_id, "get_issue_details", args).await {
            Ok(details) => {
                let body = format_issue(&details);
                let now = now_ms();
                self.store.exec("UPDATE tickets SET body = ?, body_fetched_at = ? WHERE id = ?", &[json!(body), json!(now), json!(id)])?;
                out["body"] = json!(body);
                out["bodyFetchedAt"] = json!(now);
            }
            // The last copy is still worth showing.
            Err(e) => out["detailError"] = json!(e.to_string()),
        }
        Ok(out)
    }
}

/// Turns Sentry's issue details into the Markdown shown in Buli and handed to a session: the error,
/// the most recent frames and a few tags. Details about the affected person are left out.
pub fn format_issue(d: &Value) -> String {
    if let Some(text) = d.as_str() {
        return truncate(text.trim(), 8000);
    }
    let event = &d["event"];
    let mut out = String::new();
    let exceptions = event["exceptions"].as_array().cloned().unwrap_or_default();
    for ex in &exceptions {
        let (kind, value) = (ex["type"].as_str().unwrap_or("Error"), ex["value"].as_str().unwrap_or(""));
        out.push_str(&format!("**{kind}**: {}\n\n", truncate(value, 400)));
        let frames = ex["stacktrace"]["frames"].as_array().cloned().unwrap_or_default();
        if !frames.is_empty() {
            out.push_str("```text\n");
            // Sentry lists the oldest call first; the crash site is what matters.
            for f in frames.iter().rev().take(12) {
                let file = f["filename"].as_str().unwrap_or("?");
                // Absolute paths are long and machine-specific: the last two segments are enough to find the file.
                let short = if file.starts_with('/') { file.rsplit('/').take(2).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("/") } else { file.to_string() };
                let place = match (f["lineNo"].as_i64(), f["colNo"].as_i64()) {
                    (Some(l), Some(c)) => format!("{short}:{l}:{c}"),
                    (Some(l), None) => format!("{short}:{l}"),
                    _ => short,
                };
                out.push_str(&format!("  at {} ({place})\n", f["function"].as_str().unwrap_or("?")));
            }
            if frames.len() > 12 {
                out.push_str(&format!("  … {} more frames\n", frames.len() - 12));
            }
            out.push_str("```\n\n");
        }
    }
    if exceptions.is_empty() {
        if let Some(msg) = str_of(event, "message") {
            out.push_str(&format!("{}\n\n", truncate(msg, 1500)));
        }
    }
    let wanted = ["release", "environment", "os", "runtime", "browser", "handled", "level"];
    let tags: Vec<String> = event["tags"]
        .as_array()
        .map(|a| a.iter().filter(|t| wanted.contains(&t["key"].as_str().unwrap_or(""))).map(|t| format!("`{}` {}", t["key"].as_str().unwrap_or(""), t["value"].as_str().unwrap_or(""))).collect())
        .unwrap_or_default();
    if !tags.is_empty() {
        out.push_str(&tags.join(" · "));
        out.push('\n');
    }
    if out.trim().is_empty() {
        // An unknown shape: better the raw answer than nothing.
        let raw = serde_json::to_string_pretty(d).unwrap_or_default();
        return format!("```json\n{}\n```", truncate(&raw, 6000));
    }
    out.trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_details_become_a_short_markdown_body_without_the_person() {
        let d = json!({
            "issue": { "shortId": "APP-1" },
            "event": {
                "exceptions": [{ "type": "Error", "value": "write after end", "stacktrace": { "frames": [
                    { "filename": "/a/b/c/main.js", "function": "start", "lineNo": 1, "colNo": 2 },
                    { "filename": "node:internal/streams/writable", "function": "_write", "lineNo": 487, "colNo": 11 }
                ] } }],
                "user": { "email": "someone@example.test" },
                "tags": [{ "key": "release", "value": "v1.0.1" }, { "key": "server_name", "value": "host.local" }]
            }
        });
        let body = format_issue(&d);
        assert!(body.starts_with("**Error**: write after end"));
        // Most recent frame first, paths shortened.
        let (crash, entry) = (body.find("_write (node:internal/streams/writable:487:11)").unwrap(), body.find("start (c/main.js:1:2)").unwrap());
        assert!(crash < entry);
        assert!(body.contains("`release` v1.0.1"));
        assert!(!body.contains("someone@example.test") && !body.contains("host.local"));
    }

    #[test]
    fn an_unknown_shape_is_shown_as_is() {
        assert_eq!(format_issue(&json!("# Issue APP-1\nplain text")), "# Issue APP-1\nplain text");
        assert!(format_issue(&json!({ "surprise": true })).starts_with("```json"));
    }
}
