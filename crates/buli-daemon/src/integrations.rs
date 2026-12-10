//! Integrations a project can connect. The first one is Sentry, through its remote MCP server:
//! Buli signs in with OAuth (no token to paste), lists issues for "Issues & feedback", and relays the
//! same server to the project's sessions so Claude can dig into an issue.

use crate::mcp_client::{host_of, is_unauthorized, short, McpSession};
use crate::util::{new_id, new_uuid, now_ms, str_of};
use crate::Buli;
use anyhow::{anyhow, bail, Result};
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const EXPIRED: &str = "Sentry needs you to sign in again.";

/// Where Sentry's MCP server lives. Tests point this at a local stand-in.
pub fn sentry_base() -> String {
    std::env::var("BULI_SENTRY_MCP_URL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "https://mcp.sentry.dev".into()).trim_end_matches('/').to_string()
}

struct Pending {
    integration_id: String,
    verifier: String,
    client_id: String,
    token_endpoint: String,
    redirect_uri: String,
    created_at: i64,
}

#[derive(Default)]
pub struct OAuthState {
    /// Sign-ins waiting for the browser to come back, by `state`.
    pending: parking_lot::Mutex<HashMap<String, Pending>>,
    /// One token refresh at a time: refresh tokens are single-use.
    refresh: tokio::sync::Mutex<()>,
}

/// What a space needs to talk to Sentry.
pub struct SentryTarget {
    pub integration_id: String,
    pub org: String,
    pub project: String,
    pub region_url: Option<String>,
    pub read_only_tools: Vec<String>,
    pub search_props: Vec<String>,
}

pub(crate) fn secret_key(integration_id: &str) -> String {
    format!("integration:{integration_id}")
}

fn pkce_challenge(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

impl Buli {
    // ------------------------------------------------------------------ rows

    /// For the snapshot: no secrets, only what the UI shows.
    pub fn integrations_list(&self) -> Result<Vec<Value>> {
        let mut rows = self.store.rows("SELECT id, project_id, kind, status, config_json, error FROM integrations ORDER BY created_at", &[])?;
        for r in rows.iter_mut() {
            let c = r["config"].clone();
            r["config"] = json!({ "org": c["org"], "orgs": c["orgs"].as_array().map(|a| a.iter().map(|o| o["slug"].clone()).collect::<Vec<_>>()).unwrap_or_default() });
        }
        Ok(rows)
    }

    fn integration(&self, id: &str) -> Result<Value> {
        self.store.row("SELECT id, project_id, kind, status, config_json, error FROM integrations WHERE id = ?", &[json!(id)])?.ok_or_else(|| anyhow!("Integration not found"))
    }

    pub(crate) fn integration_of(&self, project_id: &str, kind: &str) -> Result<Option<Value>> {
        self.store.row("SELECT id, project_id, kind, status, config_json, error FROM integrations WHERE project_id = ? AND kind = ?", &[json!(project_id), json!(kind)])
    }

    pub(crate) fn integration_status(&self, id: &str, status: &str, error: Option<&str>) -> Result<()> {
        self.store.exec("UPDATE integrations SET status = ?, error = ? WHERE id = ?", &[json!(status), json!(error), json!(id)])?;
        self.changed();
        Ok(())
    }

    // ------------------------------------------------------------------ sign-in

    /// Starts the OAuth sign-in and opens the browser on Sentry's consent page.
    pub async fn integration_connect(&self, project_id: &str, kind: &str) -> Result<Value> {
        if kind != "sentry" {
            bail!("Unknown integration: {kind}");
        }
        self.store.row("SELECT id FROM projects WHERE id = ?", &[json!(project_id)])?.ok_or_else(|| anyhow!("Project not found"))?;
        let base = sentry_base();
        let host = host_of(&base);
        let meta: Value = self
            .http
            .get(format!("{base}/.well-known/oauth-authorization-server"))
            .timeout(std::time::Duration::from_secs(20))
            .send()
            .await
            .map_err(|e| anyhow!("Could not reach {host}: {}", short(&e)))?
            .json()
            .await
            .map_err(|_| anyhow!("{host} did not describe how to sign in"))?;
        let (Some(authorize), Some(token_endpoint), Some(register)) = (str_of(&meta, "authorization_endpoint"), str_of(&meta, "token_endpoint"), str_of(&meta, "registration_endpoint")) else {
            bail!("{host} does not let apps register themselves, so Buli cannot sign in");
        };
        let redirect_uri = format!("{}/oauth/callback", self.base_url.read());
        // The daemon's port changes between launches and the redirect address must match exactly,
        // so each sign-in registers its own client.
        let client: Value = self
            .http
            .post(register)
            .timeout(std::time::Duration::from_secs(20))
            .json(&json!({
                "client_name": "Buli",
                "redirect_uris": [redirect_uri],
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none",
            }))
            .send()
            .await
            .map_err(|e| anyhow!("Could not reach {host}: {}", short(&e)))?
            .json()
            .await
            .map_err(|_| anyhow!("{host} refused to register Buli"))?;
        let client_id = str_of(&client, "client_id").ok_or_else(|| anyhow!("{host} refused to register Buli"))?.to_string();

        let id = match self.integration_of(project_id, kind)? {
            Some(row) => row["id"].as_str().unwrap_or_default().to_string(),
            None => {
                let id = new_id("int");
                self.store.exec("INSERT INTO integrations (id, project_id, kind, status, created_at) VALUES (?, ?, ?, 'connecting', ?)", &[json!(id), json!(project_id), json!(kind), json!(now_ms())])?;
                id
            }
        };
        let verifier = format!("{}{}", new_uuid().replace('-', ""), new_uuid().replace('-', ""));
        let state = new_uuid();
        let mut url = reqwest::Url::parse(authorize)?;
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", &client_id)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("state", &state)
            .append_pair("code_challenge", &pkce_challenge(&verifier))
            .append_pair("code_challenge_method", "S256")
            .append_pair("resource", &format!("{base}/mcp"));
        {
            let mut pending = self.oauth.pending.lock();
            let cutoff = now_ms() - 30 * 60 * 1000;
            pending.retain(|_, p| p.created_at > cutoff);
            pending.insert(state, Pending { integration_id: id.clone(), verifier, client_id, token_endpoint: token_endpoint.to_string(), redirect_uri, created_at: now_ms() });
        }
        self.changed();
        self.open_external(url.as_str()).await?;
        Ok(json!({ "id": id, "url": url.as_str() }))
    }

    /// The browser came back from Sentry. Returns the sentence shown on the page.
    pub async fn oauth_callback(&self, q: &HashMap<String, String>) -> Result<&'static str> {
        let state = q.get("state").map(String::as_str).unwrap_or_default();
        let pending = self.oauth.pending.lock().remove(state).ok_or_else(|| anyhow!("This sign-in link is no longer valid. Start again from Buli."))?;
        let id = pending.integration_id.as_str();
        let fail = |msg: String| -> anyhow::Error {
            // A first sign-in that fails leaves nothing behind; a failed reconnection keeps its state.
            let _ = self.store.exec("DELETE FROM integrations WHERE id = ? AND status = 'connecting'", &[json!(id)]);
            self.changed();
            anyhow!(msg)
        };
        if let Some(err) = q.get("error") {
            let detail = q.get("error_description").unwrap_or(err);
            return Err(fail(format!("Sentry did not grant access ({detail}).")));
        }
        let code = q.get("code").ok_or_else(|| fail("Sentry did not return an authorisation code.".into()))?;
        let tokens = self
            .token_request(&pending.token_endpoint, &[("grant_type", "authorization_code"), ("code", code), ("redirect_uri", &pending.redirect_uri), ("client_id", &pending.client_id), ("code_verifier", &pending.verifier)])
            .await
            .map_err(|e| fail(e.to_string()))?;
        // A reconnection that fails half-way must leave the sign-in that was there untouched.
        let previous = self.secret_get(&secret_key(id));
        self.save_tokens(id, &tokens, &pending.client_id, &pending.token_endpoint, None).map_err(|e| fail(e.to_string()))?;
        if let Err(e) = self.sentry_finish_connect(id).await {
            match &previous {
                Some(p) => {
                    let _ = self.secret_set(&secret_key(id), p);
                }
                None => self.secret_delete(&secret_key(id)),
            }
            return Err(fail(e.to_string()));
        }
        Ok("Sentry is connected. You can close this tab and go back to Buli.")
    }

    async fn token_request(&self, endpoint: &str, form: &[(&str, &str)]) -> Result<Value> {
        let host = host_of(endpoint);
        let res = self.http.post(endpoint).timeout(std::time::Duration::from_secs(20)).form(form).send().await.map_err(|e| anyhow!("Could not reach {host}: {}", short(&e)))?;
        let status = res.status();
        let body: Value = res.json().await.unwrap_or(Value::Null);
        if !status.is_success() || str_of(&body, "access_token").is_none() {
            let why = str_of(&body, "error_description").or(str_of(&body, "error")).unwrap_or("no token returned");
            // Marks a refusal (as opposed to a network problem) for the refresh path.
            return Err(anyhow::Error::new(Refused).context(format!("{host} refused the sign-in: {why}")));
        }
        Ok(body)
    }

    fn save_tokens(&self, id: &str, tokens: &Value, client_id: &str, token_endpoint: &str, previous_refresh: Option<&str>) -> Result<()> {
        let expires_at = tokens["expires_in"].as_i64().map(|s| now_ms() + s * 1000);
        self.secret_set(
            &secret_key(id),
            &json!({
                "accessToken": tokens["access_token"],
                // Servers that do not rotate refresh tokens leave the field out: keep the one we have.
                "refreshToken": str_of(tokens, "refresh_token").or(previous_refresh),
                "expiresAt": expires_at,
                "clientId": client_id,
                "tokenEndpoint": token_endpoint,
            }),
        )
    }

    /// After sign-in: which tools are read-only, and which organisations the account can see.
    async fn sentry_finish_connect(&self, id: &str) -> Result<()> {
        let token = self.sentry_token(id, false).await?;
        let url = format!("{}/mcp", sentry_base());
        let mut mcp = McpSession::open(&self.http, &url, &token).await?;
        let tools = mcp.list_tools().await?;
        let read_only: Vec<&str> = tools.iter().filter(|t| t["annotations"]["readOnlyHint"] == true).filter_map(|t| t["name"].as_str()).collect();
        let search_props: Vec<String> =
            tools.iter().find(|t| t["name"] == "search_issues").and_then(|t| t["inputSchema"]["properties"].as_object()).map(|o| o.keys().cloned().collect()).unwrap_or_default();
        let found = mcp.call_tool("find_organizations", json!({})).await?;
        let orgs: Vec<Value> = found["organizations"]
            .as_array()
            .ok_or_else(|| anyhow!("Sentry answered in a format Buli does not understand (organisations)."))?
            .iter()
            .filter(|o| o["slug"].is_string())
            .map(|o| json!({ "slug": o["slug"], "regionUrl": o["regionUrl"] }))
            .collect();
        if orgs.is_empty() {
            bail!("This Sentry account has no organisation.");
        }
        let previous = self.integration(id)?["config"]["org"].as_str().map(str::to_string);
        // Keep the organisation already chosen; with a single one there is nothing to choose.
        let chosen = orgs.iter().find(|o| o["slug"].as_str() == previous.as_deref()).or(if orgs.len() == 1 { orgs.first() } else { None });
        let config = json!({
            "orgs": orgs,
            "org": chosen.map(|o| o["slug"].clone()),
            "regionUrl": chosen.map(|o| o["regionUrl"].clone()),
            "readOnlyTools": read_only,
            "searchProps": search_props,
        });
        self.store.exec("UPDATE integrations SET status = 'connected', error = NULL, config_json = ? WHERE id = ?", &[json!(config.to_string()), json!(id)])?;
        self.changed();
        Ok(())
    }

    // ------------------------------------------------------------------ tokens

    /// A valid access token, refreshed when it is about to expire (or when `force` says the server refused it).
    pub async fn sentry_token(&self, id: &str, force: bool) -> Result<String> {
        let key = secret_key(id);
        // No stored sign-in (removed from the Keychain, say): the only way forward is to sign in again.
        let read = || {
            self.secret_get(&key).ok_or_else(|| {
                let _ = self.integration_status(id, "expired", Some(EXPIRED));
                anyhow!(EXPIRED)
            })
        };
        let fresh = |s: &Value| s["expiresAt"].as_i64().is_none_or(|t| t - 60_000 > now_ms());
        let before = read()?;
        if !force && fresh(&before) {
            return Ok(before["accessToken"].as_str().unwrap_or_default().to_string());
        }
        let _guard = self.oauth.refresh.lock().await;
        // Someone else may have refreshed while we waited.
        let s = read()?;
        if s["accessToken"] != before["accessToken"] && fresh(&s) {
            return Ok(s["accessToken"].as_str().unwrap_or_default().to_string());
        }
        let (Some(refresh), Some(client_id), Some(endpoint)) = (str_of(&s, "refreshToken"), str_of(&s, "clientId"), str_of(&s, "tokenEndpoint")) else {
            self.integration_status(id, "expired", Some(EXPIRED))?;
            bail!(EXPIRED);
        };
        match self.token_request(endpoint, &[("grant_type", "refresh_token"), ("refresh_token", refresh), ("client_id", client_id)]).await {
            Ok(tokens) => {
                self.save_tokens(id, &tokens, client_id, endpoint, Some(refresh))?;
                Ok(tokens["access_token"].as_str().unwrap_or_default().to_string())
            }
            Err(e) if e.downcast_ref::<Refused>().is_some() => {
                self.integration_status(id, "expired", Some(EXPIRED))?;
                bail!(EXPIRED)
            }
            // Offline: the sign-in may still be good.
            Err(e) => Err(e),
        }
    }

    /// Calls one Sentry tool, refreshing the token once if the server refuses it.
    pub async fn sentry_call(&self, id: &str, tool: &str, args: Value) -> Result<Value> {
        let url = format!("{}/mcp", sentry_base());
        let mut force = false;
        loop {
            let token = self.sentry_token(id, force).await?;
            let result = async {
                let mut mcp = McpSession::open(&self.http, &url, &token).await?;
                mcp.call_tool(tool, args.clone()).await
            }
            .await;
            match result {
                Err(e) if is_unauthorized(&e) && !force => force = true,
                Err(e) if is_unauthorized(&e) => {
                    self.integration_status(id, "expired", Some(EXPIRED))?;
                    bail!(EXPIRED);
                }
                other => return other,
            }
        }
    }

    // ------------------------------------------------------------------ configuration

    pub fn integration_set_org(&self, id: &str, org: &str) -> Result<()> {
        let row = self.integration(id)?;
        let mut config = row["config"].clone();
        let found = config["orgs"].as_array().and_then(|a| a.iter().find(|o| o["slug"] == org)).cloned().ok_or_else(|| anyhow!("This Sentry account cannot see the organisation {org}"))?;
        if config["org"] != org {
            // Projects belong to an organisation: the spaces have to choose again.
            self.store.exec("UPDATE spaces SET sentry_project = NULL, tickets_sync_json = NULL WHERE project_id = ?", &[row["projectId"].clone()])?;
        }
        config["org"] = json!(org);
        config["regionUrl"] = found["regionUrl"].clone();
        self.store.exec("UPDATE integrations SET config_json = ? WHERE id = ?", &[json!(config.to_string()), json!(id)])?;
        self.changed();
        Ok(())
    }

    /// Forgets the sign-in. Tickets already imported stay.
    pub fn integration_disconnect(&self, id: &str) -> Result<()> {
        let row = self.integration(id)?;
        self.secret_delete(&secret_key(id));
        if row["kind"] == "sentry" {
            self.store.exec("UPDATE spaces SET sentry_project = NULL, tickets_sync_json = NULL WHERE project_id = ?", &[row["projectId"].clone()])?;
        }
        self.store.exec("DELETE FROM integrations WHERE id = ?", &[json!(id)])?;
        self.changed();
        Ok(())
    }

    /// Project slugs of the connected organisation, for the space settings.
    pub async fn sentry_projects(&self, project_id: &str) -> Result<Vec<String>> {
        let row = self.integration_of(project_id, "sentry")?.filter(|r| r["status"] == "connected").ok_or_else(|| anyhow!("Sentry is not connected for this project"))?;
        let id = row["id"].as_str().unwrap_or_default();
        let org = str_of(&row["config"], "org").ok_or_else(|| anyhow!("Choose a Sentry organisation first"))?;
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..20 {
            let mut args = json!({ "organizationSlug": org });
            if let Some(r) = str_of(&row["config"], "regionUrl") {
                args["regionUrl"] = json!(r);
            }
            if let Some(c) = &cursor {
                args["cursor"] = json!(c);
            }
            let page = self.sentry_call(id, "find_projects", args).await?;
            let projects = page["projects"].as_array().ok_or_else(|| anyhow!("Sentry answered in a format Buli does not understand (projects)."))?;
            out.extend(projects.iter().filter_map(|p| p["slug"].as_str().map(str::to_string)));
            cursor = page["nextCursor"].as_str().map(str::to_string);
            if cursor.is_none() {
                break;
            }
        }
        out.sort();
        Ok(out)
    }

    /// Sentry for a space: its project has a connected integration and the space chose a Sentry project.
    pub fn sentry_for_space(&self, space_id: &str) -> Result<Option<SentryTarget>> {
        let Some(row) = self.store.row(
            "SELECT sp.sentry_project, i.id, i.config_json FROM spaces sp JOIN integrations i ON i.project_id = sp.project_id AND i.kind = 'sentry' \
             WHERE sp.id = ? AND sp.kind = 'dev' AND sp.sentry_project IS NOT NULL AND i.status = 'connected'",
            &[json!(space_id)],
        )?
        else {
            return Ok(None);
        };
        let c = &row["config"];
        let Some(org) = str_of(c, "org") else { return Ok(None) };
        let list = |k: &str| c[k].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
        Ok(Some(SentryTarget {
            integration_id: row["id"].as_str().unwrap_or_default().to_string(),
            org: org.to_string(),
            project: row["sentryProject"].as_str().unwrap_or_default().to_string(),
            region_url: str_of(c, "regionUrl").map(str::to_string),
            read_only_tools: list("readOnlyTools"),
            search_props: list("searchProps"),
        }))
    }

    // ------------------------------------------------------------------ relay for sessions

    /// Added to a session's system prompt when its space is set up for Sentry.
    pub fn sentry_prompt(&self, space_id: &str) -> Option<String> {
        let t = self.sentry_for_space(space_id).ok().flatten()?;
        let region = t.region_url.map(|r| format!(", region URL `{r}`")).unwrap_or_default();
        Some(format!(
            "\n\nThe `sentry` MCP tools are connected to this space's Sentry project: organisation `{}`, project `{}`{region}. \
             Pass these to the tools instead of looking them up. Use them to read issues, events and traces when a task is about an error.",
            t.org, t.project
        ))
    }

    /// Claude talks to this address instead of Sentry: the daemon adds the token, so it never
    /// appears on a command line and a session outlives a token refresh.
    pub async fn sentry_proxy(&self, session_id: &str, method: Method, headers: &HeaderMap, body: Bytes) -> Response {
        let target = self.session(session_id).and_then(|s| self.sentry_for_space(s["spaceId"].as_str().unwrap_or_default()));
        let target = match target {
            Ok(Some(t)) => t,
            Ok(None) => return (StatusCode::NOT_FOUND, "Sentry is not connected for this space.").into_response(),
            Err(e) => return (StatusCode::NOT_FOUND, e.to_string()).into_response(),
        };
        // The general address, where the token is known to be valid: the project-scoped one
        // (`/mcp/<org>/<project>`) is a separate OAuth resource. The session is told which
        // organisation and project to use instead (see `sentry_prompt`).
        let url = format!("{}/mcp", sentry_base());
        let method = reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::POST);
        let mut force = false;
        loop {
            let token = match self.sentry_token(&target.integration_id, force).await {
                Ok(t) => t,
                Err(e) => return (StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
            };
            let mut req = self.http.request(method.clone(), &url).bearer_auth(token).body(body.clone());
            for name in ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"] {
                if let Some(v) = headers.get(name).and_then(|v| v.to_str().ok()) {
                    req = req.header(name, v);
                }
            }
            let res = match req.send().await {
                Ok(r) => r,
                Err(e) => return (StatusCode::BAD_GATEWAY, format!("Could not reach Sentry: {}", short(&e))).into_response(),
            };
            if res.status() == reqwest::StatusCode::UNAUTHORIZED {
                if !force {
                    force = true;
                    continue;
                }
                let _ = self.integration_status(&target.integration_id, "expired", Some(EXPIRED));
                return (StatusCode::BAD_GATEWAY, format!("{EXPIRED} Reconnect it in Buli: Settings → Projects.")).into_response();
            }
            let mut out = Response::builder().status(res.status().as_u16());
            for name in ["content-type", "mcp-session-id", "cache-control"] {
                if let Some(v) = res.headers().get(name).and_then(|v| v.to_str().ok()) {
                    out = out.header(name, v);
                }
            }
            return out.body(Body::from_stream(res.bytes_stream())).unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
        }
    }
}

/// The token endpoint said no (as opposed to not being reachable).
#[derive(Debug)]
struct Refused;

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "refused")
    }
}

impl std::error::Error for Refused {}
