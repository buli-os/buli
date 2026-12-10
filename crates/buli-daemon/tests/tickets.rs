//! "Issues & feedback" and the Sentry integration, through the daemon's RPC surface.
//! Sentry is a local stand-in that speaks OAuth (registration, PKCE, refresh) and MCP.

use axum::extract::{Form, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use buli_daemon::{api::dispatch, Config, Core, Buli};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

// ------------------------------------------------------------------------------------------- fake Sentry

#[derive(Default)]
struct Fake {
    /// code → PKCE challenge, as left by the consent page.
    codes: HashMap<String, String>,
    /// Access tokens the MCP endpoint accepts.
    valid: Vec<String>,
    refresh: Option<String>,
    refuse_refresh: bool,
    /// `find_organizations` answers with an error, as during an outage.
    fail_orgs: bool,
    issued: u32,
    orgs: Vec<&'static str>,
    open: Vec<Value>,
    resolved: Vec<Value>,
    /// (tool, arguments) of every tool call.
    calls: Vec<(String, Value)>,
    /// Authorization headers seen by the MCP endpoint.
    seen_auth: Vec<String>,
    redirect_uris: Vec<String>,
}

type Shared = Arc<Mutex<Fake>>;

fn issue(id: &str, title: &str, status: &str) -> Value {
    json!({ "shortId": id, "title": title, "url": format!("https://acme.sentry.test/issues/{id}"), "status": status, "substatus": "new", "issueCategory": "error",
            "occurrences": 3, "usersImpacted": 2, "firstSeen": "2026-10-30T21:00:00Z", "lastSeen": "2026-11-28T21:00:00Z", "culprit": "main.js", "projectSlug": "web" })
}

fn tokens(f: &mut Fake) -> Value {
    f.issued += 1;
    let access = format!("at-{}", f.issued);
    f.valid = vec![access.clone()];
    f.refresh = Some(format!("rt-{}", f.issued));
    json!({ "access_token": access, "refresh_token": f.refresh, "token_type": "Bearer", "expires_in": 3600 })
}

async fn fake_metadata(headers: HeaderMap) -> Json<Value> {
    let base = format!("http://{}", headers["host"].to_str().unwrap());
    Json(json!({ "issuer": base, "authorization_endpoint": format!("{base}/oauth/authorize"), "token_endpoint": format!("{base}/oauth/token"), "registration_endpoint": format!("{base}/oauth/register") }))
}

async fn fake_register(State(f): State<Shared>, Json(body): Json<Value>) -> Json<Value> {
    let mut f = f.lock().unwrap();
    f.redirect_uris = body["redirect_uris"].as_array().unwrap().iter().map(|u| u.as_str().unwrap().to_string()).collect();
    assert_eq!(body["token_endpoint_auth_method"], "none");
    Json(json!({ "client_id": "client-1" }))
}

/// The consent page: the "user" always agrees, and the browser is sent back to Buli with a code.
async fn fake_authorize(State(f): State<Shared>, Query(q): Query<HashMap<String, String>>) -> Response {
    let mut f = f.lock().unwrap();
    assert_eq!(q["response_type"], "code");
    assert_eq!(q["code_challenge_method"], "S256");
    assert!(q["resource"].ends_with("/mcp"));
    assert!(f.redirect_uris.contains(&q["redirect_uri"]), "redirect_uri must be the registered one");
    let code = format!("code-{}", f.codes.len() + 1);
    f.codes.insert(code.clone(), q["code_challenge"].clone());
    Redirect::to(&format!("{}?code={code}&state={}", q["redirect_uri"], q["state"])).into_response()
}

async fn fake_token(State(f): State<Shared>, Form(form): Form<HashMap<String, String>>) -> Response {
    let mut f = f.lock().unwrap();
    let refuse = || (StatusCode::BAD_REQUEST, Json(json!({ "error": "invalid_grant" }))).into_response();
    match form["grant_type"].as_str() {
        "authorization_code" => {
            let Some(challenge) = f.codes.remove(&form["code"]) else { return refuse() };
            let proof = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(form["code_verifier"].as_bytes()));
            if proof != challenge || form["client_id"] != "client-1" {
                return refuse();
            }
            Json(tokens(&mut f)).into_response()
        }
        "refresh_token" => {
            if f.refuse_refresh || f.refresh.as_deref() != Some(form["refresh_token"].as_str()) {
                return refuse();
            }
            Json(tokens(&mut f)).into_response()
        }
        _ => refuse(),
    }
}

async fn fake_mcp(State(f): State<Shared>, headers: HeaderMap, Json(body): Json<Value>) -> Response {
    let mut f = f.lock().unwrap();
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    f.seen_auth.push(auth.clone());
    if !f.valid.iter().any(|t| auth == format!("Bearer {t}")) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let reply = |result: Value| json!({ "jsonrpc": "2.0", "id": body["id"], "result": result });
    let tool = |v: Value| reply(json!({ "content": [{ "type": "text", "text": v.to_string() }] }));
    match body["method"].as_str().unwrap_or("") {
        "initialize" => ([("mcp-session-id", "fake-session")], Json(reply(json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": { "name": "fake-sentry", "version": "1" } })))).into_response(),
        "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
        "tools/list" => Json(reply(json!({ "tools": [
            { "name": "find_organizations", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": {} } },
            { "name": "search_issues", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "organizationSlug": {}, "projectSlugOrId": {}, "query": {}, "limit": {}, "period": {}, "sort": {}, "regionUrl": {} } } },
            { "name": "get_issue_details", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": {} } },
            { "name": "update_issue", "annotations": { "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": {} } },
        ] }))).into_response(),
        "tools/call" => {
            let (name, args) = (body["params"]["name"].as_str().unwrap().to_string(), body["params"]["arguments"].clone());
            f.calls.push((name.clone(), args.clone()));
            let out = match name.as_str() {
                "find_organizations" if f.fail_orgs => reply(json!({ "isError": true, "content": [{ "type": "text", "text": "Sentry is having a moment" }] })),
                "find_organizations" => tool(json!({ "organizations": f.orgs.iter().map(|o| json!({ "slug": o, "regionUrl": "https://us.sentry.test" })).collect::<Vec<_>>(), "nextCursor": null })),
                "find_projects" => tool(json!({ "projects": [{ "slug": "web" }, { "slug": "api" }], "nextCursor": null })),
                "search_issues" => tool(json!({ "issues": if args["query"] == "is:resolved" { f.resolved.clone() } else { f.open.clone() } })),
                "get_issue_details" => tool(json!({ "issue": { "shortId": args["issueId"] }, "event": {
                    "exceptions": [{ "type": "Error", "value": "write after end", "stacktrace": { "frames": [{ "filename": "/app/build/main.js", "function": "flush", "lineNo": 12, "colNo": 3 }] } }],
                    "user": { "email": "someone@example.test" }, "tags": [{ "key": "release", "value": "v1.0.1" }] } })),
                _ => reply(json!({ "isError": true, "content": [{ "type": "text", "text": "unknown tool" }] })),
            };
            // Tool results come back as an event stream, as the real server may send them: an
            // unrelated message first, the reply cut in two, and a stream that is never closed.
            use futures_util::StreamExt;
            let event = format!("event: message\ndata: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{{}}}}\n\nevent: message\ndata: {out}\n\n");
            let (head, tail) = event.split_at(event.len() / 2);
            let parts = vec![Ok::<_, std::io::Error>(head.to_string()), Ok(tail.to_string())];
            let body = axum::body::Body::from_stream(futures_util::stream::iter(parts).chain(futures_util::stream::pending()));
            ([("content-type", "text/event-stream")], body).into_response()
        }
        _ => StatusCode::BAD_REQUEST.into_response(),
    }
}

/// One stand-in for the whole test binary, on its own thread so it outlives each test's runtime.
fn fake() -> &'static (Shared, String) {
    static ONCE: OnceLock<(Shared, String)> = OnceLock::new();
    ONCE.get_or_init(|| {
        let state: Shared = Arc::default();
        let (tx, rx) = std::sync::mpsc::channel();
        let s = state.clone();
        std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async move {
                let app = Router::new()
                    .route("/.well-known/oauth-authorization-server", get(fake_metadata))
                    .route("/oauth/register", post(fake_register))
                    .route("/oauth/authorize", get(fake_authorize))
                    .route("/oauth/token", post(fake_token))
                    .route("/mcp", post(fake_mcp))
                    .with_state(s);
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                tx.send(listener.local_addr().unwrap().port()).unwrap();
                axum::serve(listener, app).await.unwrap();
            });
        });
        let url = format!("http://127.0.0.1:{}", rx.recv().unwrap());
        // SAFETY: set once, before any daemon in this binary reads it.
        unsafe {
            std::env::set_var("BULI_SENTRY_MCP_URL", &url);
            std::env::set_var("BULI_NO_OPEN", "1");
        }
        (state, url)
    })
}

/// The stand-in is shared: tests that use it run one at a time, each from a clean state.
async fn sentry() -> (tokio::sync::MutexGuard<'static, ()>, Shared) {
    static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let guard = SERIAL.lock().await;
    let (state, _) = fake();
    *state.lock().unwrap() = Fake { orgs: vec!["acme"], open: vec![issue("WEB-1", "Error: write after end", "unresolved"), issue("WEB-2", "TypeError: x is undefined", "unresolved")], ..Fake::default() };
    (guard, state.clone())
}

// ------------------------------------------------------------------------------------------- harness

struct T {
    buli: Core,
    dir: tempfile::TempDir,
}

async fn boot() -> T {
    fake();
    let dir = tempfile::tempdir().unwrap();
    let buli = Buli::open(dir.path(), Config { token: "test-token".into(), claude_bin: Some("/usr/bin/true".into()), idle_secs: 900 }).unwrap();
    // Off until the user asks for it.
    buli.modules_set(&json!({ "issues": true })).unwrap();
    buli_daemon::server::serve(buli.clone(), 0).await.unwrap();
    T { buli, dir }
}

async fn rpc(buli: &Core, method: &str, params: Value) -> Value {
    dispatch(buli, method, &params).await.unwrap_or_else(|e| panic!("{method} failed: {e}"))
}

async fn rpc_err(buli: &Core, method: &str, params: Value) -> String {
    dispatch(buli, method, &params).await.err().map(|e| e.to_string()).unwrap_or_else(|| panic!("{method} should have failed"))
}

fn make_repo(root: &Path) -> PathBuf {
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("README.md"), "# Demo\n").unwrap();
    let out = std::process::Command::new("sh").arg("-c").arg("git init -q -b main && git config user.email t@t.t && git config user.name T && git add -A && git commit -q -m init").current_dir(&repo).output().unwrap();
    assert!(out.status.success());
    repo.canonicalize().unwrap()
}

/// Project with a Development space; returns (project id, space id, section id).
async fn dev_space(t: &T) -> (String, String, String) {
    let repo = make_repo(t.dir.path());
    let p = rpc(&t.buli, "project.create", json!({ "name": "Demo", "repoPath": repo, "spaces": [{ "name": "App", "kind": "dev" }, { "name": "Notes", "kind": "general" }] })).await;
    let space = p["firstSpaceId"].as_str().unwrap().to_string();
    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    let section = snap["sections"].as_array().unwrap().iter().find(|s| s["familyId"] == space.as_str()).unwrap()["id"].as_str().unwrap().to_string();
    (p["id"].as_str().unwrap().to_string(), space, section)
}

async fn tickets(buli: &Core) -> Vec<Value> {
    rpc(buli, "snapshot", json!({})).await["modules"]["issues"]["tickets"].as_array().unwrap().clone()
}

async fn ticket(buli: &Core, external: &str) -> Value {
    tickets(buli).await.into_iter().find(|t| t["externalId"] == external).unwrap_or_else(|| panic!("no ticket {external}"))
}

async fn integration(buli: &Core) -> Value {
    rpc(buli, "snapshot", json!({})).await["integrations"][0].clone()
}

/// Signs in the way a person would: Buli hands out the consent address, the browser follows it and
/// lands back on the daemon. Then the space picks its Sentry project.
async fn connect(t: &T, project: &str, space: &str) -> String {
    let started = rpc(&t.buli, "integration.connect", json!({ "projectId": project, "kind": "sentry" })).await;
    let page = reqwest::get(started["url"].as_str().unwrap()).await.unwrap();
    let (status, text) = (page.status(), page.text().await.unwrap());
    assert!(status.is_success() && text.contains("Sentry is connected"), "callback page: {text}");
    rpc(&t.buli, "space.update", json!({ "id": space, "sentryProject": "web" })).await;
    started["id"].as_str().unwrap().to_string()
}

// ------------------------------------------------------------------------------------------- manual tickets

#[tokio::test(flavor = "multi_thread")]
async fn manual_issue_is_created_edited_labelled_and_deleted() {
    let t = boot().await;
    let (project, space, _) = dev_space(&t).await;

    assert!(rpc_err(&t.buli, "ticket.create", json!({ "spaceId": space, "title": "  " })).await.contains("title is required"));
    let a = rpc(&t.buli, "ticket.create", json!({ "spaceId": space, "title": "Keyboard navigation", "body": "Arrows between branches." })).await["id"].as_str().unwrap().to_string();
    let b = rpc(&t.buli, "ticket.create", json!({ "spaceId": space, "title": "Second" })).await["id"].as_str().unwrap().to_string();
    let all = tickets(&t.buli).await;
    let first = all.iter().find(|x| x["id"] == a.as_str()).unwrap();
    assert_eq!((first["source"].as_str(), first["n"].as_i64(), first["status"].as_str()), (Some("manual"), Some(1), Some("todo")));
    assert_eq!(all.iter().find(|x| x["id"] == b.as_str()).unwrap()["n"], 2);
    // The body is not in the snapshot; it comes with the ticket.
    assert!(first.get("body").is_none());
    assert_eq!(rpc(&t.buli, "ticket.get", json!({ "id": a })).await["body"], "Arrows between branches.");

    rpc(&t.buli, "ticket.update", json!({ "id": a, "title": "Keyboard navigation in Git Tree", "status": "doing" })).await;
    assert!(rpc_err(&t.buli, "ticket.update", json!({ "id": a, "status": "someday" })).await.contains("Unknown status"));

    // Labels belong to the project; creating one twice gives the same label.
    let bug = rpc(&t.buli, "label.create", json!({ "projectId": project, "name": "bug", "color": "red" })).await["id"].as_str().unwrap().to_string();
    let again = rpc(&t.buli, "label.create", json!({ "projectId": project, "name": "Bug" })).await["id"].as_str().unwrap().to_string();
    assert_eq!(bug, again);
    let ux = rpc(&t.buli, "label.create", json!({ "projectId": project, "name": "ux", "color": "purple" })).await["id"].as_str().unwrap().to_string();
    rpc(&t.buli, "ticket.setLabels", json!({ "id": a, "labelIds": [bug, ux, "lbl_from_elsewhere"] })).await;
    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    let first = snap["modules"]["issues"]["tickets"].as_array().unwrap().iter().find(|x| x["id"] == a.as_str()).unwrap().clone();
    assert_eq!(first["title"], "Keyboard navigation in Git Tree");
    assert_eq!(first["status"], "doing");
    assert_eq!(first["labelIds"].as_array().unwrap().len(), 2);
    assert_eq!(snap["modules"]["issues"]["labels"].as_array().unwrap().len(), 2);

    // Deleting a label takes it off the tickets; deleting a manual ticket removes it.
    rpc(&t.buli, "label.delete", json!({ "id": ux })).await;
    assert_eq!(tickets(&t.buli).await.iter().find(|x| x["id"] == a.as_str()).unwrap()["labelIds"], json!([bug]));
    rpc(&t.buli, "ticket.delete", json!({ "id": b })).await;
    assert_eq!(tickets(&t.buli).await.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn issues_live_in_development_spaces_only() {
    let t = boot().await;
    dev_space(&t).await;
    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    let general = snap["families"].as_array().unwrap().iter().find(|f| f["kind"] == "general").unwrap()["id"].as_str().unwrap().to_string();
    assert!(rpc_err(&t.buli, "ticket.create", json!({ "spaceId": general, "title": "Nope" })).await.contains("Development spaces"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_started_from_an_issue_is_linked_and_moves_it_to_in_progress() {
    let t = boot().await;
    let (_, space, section) = dev_space(&t).await;
    let id = rpc(&t.buli, "ticket.create", json!({ "spaceId": space, "title": "Fix the export button" })).await["id"].as_str().unwrap().to_string();

    let fast = rpc(&t.buli, "session.create", json!({ "sectionId": section, "title": "Fix export", "flow": "fast", "workspace": "local", "ticketId": id })).await["id"].as_str().unwrap().to_string();
    let tk = tickets(&t.buli).await[0].clone();
    assert_eq!(tk["status"], "doing");
    assert_eq!(tk["sessionIds"], json!([fast]));
    // A fast-track session has no phase, a full one starts in Plan: the choice is the user's.
    assert!(t.buli.session(&fast).unwrap()["phase"].is_null());

    // A second session on the same ticket is listed too, and a status the user set is kept.
    rpc(&t.buli, "ticket.update", json!({ "id": id, "status": "done" })).await;
    let full = rpc(&t.buli, "session.create", json!({ "sectionId": section, "title": "Export again", "workspace": "local", "ticketId": id })).await["id"].as_str().unwrap().to_string();
    assert_eq!(t.buli.session(&full).unwrap()["phase"], "plan");
    let tk = tickets(&t.buli).await[0].clone();
    assert_eq!(tk["status"], "done");
    assert_eq!(tk["sessionIds"].as_array().unwrap().len(), 2);

    // An unknown ticket stops the creation before a session exists.
    let before = rpc(&t.buli, "snapshot", json!({})).await["sessions"].as_array().unwrap().len();
    assert!(rpc_err(&t.buli, "session.create", json!({ "sectionId": section, "title": "X", "workspace": "local", "ticketId": "tkt_missing" })).await.contains("Issue not found"));
    assert_eq!(rpc(&t.buli, "snapshot", json!({})).await["sessions"].as_array().unwrap().len(), before);

    // Deleting the session removes the link, not the ticket.
    rpc(&t.buli, "session.delete", json!({ "id": fast })).await;
    assert_eq!(tickets(&t.buli).await[0]["sessionIds"], json!([full]));
}

// ------------------------------------------------------------------------------------------- Sentry

#[tokio::test(flavor = "multi_thread")]
async fn sentry_sign_in_keeps_tokens_out_of_the_database() {
    let (_serial, fake) = sentry().await;
    let t = boot().await;
    let (project, space, _) = dev_space(&t).await;
    connect(&t, &project, &space).await;

    let i = integration(&t.buli).await;
    assert_eq!((i["kind"].as_str(), i["status"].as_str()), (Some("sentry"), Some("connected")));
    // One organisation: chosen without asking.
    assert_eq!(i["config"], json!({ "org": "acme", "orgs": ["acme"] }));
    // Buli registered the address of this very daemon as the place to come back to.
    assert_eq!(fake.lock().unwrap().redirect_uris, vec![format!("{}/oauth/callback", t.buli.base_url.read())]);

    // Tokens: in the private secrets file, nowhere in SQLite or the snapshot.
    let secrets = std::fs::read_to_string(t.dir.path().join("secrets.json")).unwrap();
    assert!(secrets.contains("at-1") && secrets.contains("rt-1"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(t.dir.path().join("secrets.json")).unwrap().permissions().mode() & 0o777, 0o600);
    }
    let stored = t.buli.store.rows("SELECT config_json FROM integrations", &[]).unwrap();
    assert!(!stored[0].to_string().contains("at-1") && !stored[0].to_string().contains("rt-1"));
    assert!(!rpc(&t.buli, "snapshot", json!({})).await.to_string().contains("at-1"));

    assert_eq!(rpc(&t.buli, "integration.sentryProjects", json!({ "projectId": project })).await, json!(["api", "web"]));

    // A link that was already used, or made up, connects nothing.
    let page = reqwest::get(format!("{}/oauth/callback?code=code-9&state=made-up", t.buli.base_url.read())).await.unwrap();
    assert_eq!(page.status(), 400);
    assert!(page.text().await.unwrap().contains("no longer valid"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_sign_in_leaves_nothing_behind() {
    let (_serial, _fake) = sentry().await;
    let t = boot().await;
    let (project, _, _) = dev_space(&t).await;
    let started = rpc(&t.buli, "integration.connect", json!({ "projectId": project })).await;
    let state = reqwest::Url::parse(started["url"].as_str().unwrap()).unwrap().query_pairs().find(|(k, _)| k == "state").unwrap().1.to_string();
    // The person clicked "Deny" on Sentry's page.
    let page = reqwest::get(format!("{}/oauth/callback?error=access_denied&state={state}", t.buli.base_url.read())).await.unwrap();
    assert_eq!(page.status(), 400);
    assert!(page.text().await.unwrap().contains("did not grant access"));
    assert_eq!(rpc(&t.buli, "snapshot", json!({})).await["integrations"], json!([]));
    assert!(!t.dir.path().join("secrets.json").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn sync_imports_issues_and_follows_sentry_until_the_user_sets_a_status() {
    let (_serial, fake) = sentry().await;
    let t = boot().await;
    let (project, space, _) = dev_space(&t).await;
    assert!(rpc_err(&t.buli, "ticket.sync", json!({ "spaceId": space })).await.contains("not set up"));
    connect(&t, &project, &space).await;

    let r = rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    assert_eq!((r["imported"].as_i64(), r["updated"].as_i64(), r["capped"].as_bool()), (Some(2), Some(0), Some(false)));
    let one = ticket(&t.buli, "WEB-1").await;
    assert_eq!((one["source"].as_str(), one["title"].as_str(), one["status"].as_str(), one["sourceStatus"].as_str()), (Some("sentry"), Some("Error: write after end"), Some("todo"), Some("unresolved")));
    assert_eq!((one["meta"]["occurrences"].as_i64(), one["meta"]["users"].as_i64()), (Some(3), Some(2)));
    assert_eq!(one["url"], "https://acme.sentry.test/issues/WEB-1");
    // The search was for this space's project, unresolved, last 30 days, 100 at most.
    let search = fake.lock().unwrap().calls.iter().find(|(n, a)| n == "search_issues" && a["query"] == "is:unresolved").unwrap().1.clone();
    assert_eq!(search, json!({ "organizationSlug": "acme", "projectSlugOrId": "web", "query": "is:unresolved", "limit": 100, "period": "30d", "sort": "date", "regionUrl": "https://us.sentry.test" }));
    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    let family = snap["families"].as_array().unwrap().iter().find(|f| f["id"] == space.as_str()).unwrap().clone();
    assert_eq!(family["sentryProject"], "web");
    assert!(family["ticketsSync"]["at"].as_i64().unwrap() > 0 && family["ticketsSync"]["error"].is_null());

    // A second sync updates in place: no duplicate.
    fake.lock().unwrap().open[0]["title"] = json!("Error: write after end (again)");
    let r = rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    assert_eq!((r["imported"].as_i64(), r["updated"].as_i64()), (Some(0), Some(2)));
    assert_eq!(tickets(&t.buli).await.len(), 2);
    assert_eq!(ticket(&t.buli, "WEB-1").await["title"], "Error: write after end (again)");

    // The user takes WEB-2 in hand; then both get resolved in Sentry.
    rpc(&t.buli, "ticket.update", json!({ "id": ticket(&t.buli, "WEB-2").await["id"], "status": "doing" })).await;
    {
        let mut f = fake.lock().unwrap();
        f.resolved = vec![issue("WEB-1", "Error: write after end", "resolved"), issue("WEB-2", "TypeError: x is undefined", "resolved"), issue("WEB-0", "Fixed long ago", "resolved")];
        f.open.clear();
    }
    rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    // Untouched: follows Sentry. Touched: keeps the user's status, and shows what Sentry says.
    let (one, two) = (ticket(&t.buli, "WEB-1").await, ticket(&t.buli, "WEB-2").await);
    assert_eq!((one["status"].as_str(), one["sourceStatus"].as_str()), (Some("done"), Some("resolved")));
    assert_eq!((two["status"].as_str(), two["sourceStatus"].as_str()), (Some("doing"), Some("resolved")));
    // An issue resolved before Buli ever saw it is not imported.
    assert_eq!(tickets(&t.buli).await.len(), 2);

    // A regression reopens the untouched one.
    {
        let mut f = fake.lock().unwrap();
        f.open = vec![issue("WEB-1", "Error: write after end", "unresolved")];
        f.resolved.remove(0);
    }
    rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    assert_eq!(ticket(&t.buli, "WEB-1").await["status"], "todo");

    // Opening a Sentry ticket fetches its details once; the person affected is left out.
    let id = ticket(&t.buli, "WEB-1").await["id"].as_str().unwrap().to_string();
    let detail = rpc(&t.buli, "ticket.get", json!({ "id": id })).await;
    let body = detail["body"].as_str().unwrap();
    assert!(body.contains("**Error**: write after end") && body.contains("flush (build/main.js:12:3)") && body.contains("`release` v1.0.1"), "{body}");
    assert!(!body.contains("someone@example.test"));
    rpc(&t.buli, "ticket.get", json!({ "id": id })).await;
    assert_eq!(fake.lock().unwrap().calls.iter().filter(|(n, _)| n == "get_issue_details").count(), 1);

    // Sentry tickets are neither edited nor deleted from Buli; labels and status are Buli's own.
    assert!(rpc_err(&t.buli, "ticket.update", json!({ "id": id, "title": "Mine" })).await.contains("comes from Sentry"));
    assert!(rpc_err(&t.buli, "ticket.delete", json!({ "id": id })).await.contains("cannot be deleted"));
    // Nothing Buli did wrote to Sentry.
    assert!(fake.lock().unwrap().calls.iter().all(|(n, _)| n != "update_issue"));
}

#[tokio::test(flavor = "multi_thread")]
async fn issues_sentry_stops_listing_are_closed_unless_the_user_took_them() {
    let (_serial, fake) = sentry().await;
    fake.lock().unwrap().open.push(issue("WEB-3", "RangeError: Invalid time value", "unresolved"));
    let t = boot().await;
    let (project, space, _) = dev_space(&t).await;
    connect(&t, &project, &space).await;
    rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    rpc(&t.buli, "ticket.update", json!({ "id": ticket(&t.buli, "WEB-2").await["id"], "status": "doing" })).await;

    // WEB-1 and WEB-2 are archived in Sentry (or went quiet): neither open nor resolved any more.
    fake.lock().unwrap().open.drain(0..2);
    let r = rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    assert_eq!(r["closed"], 2);
    let (one, two, three) = (ticket(&t.buli, "WEB-1").await, ticket(&t.buli, "WEB-2").await, ticket(&t.buli, "WEB-3").await);
    // Untouched: out of Todo. Taken by the user: status kept, with what Sentry says.
    assert_eq!((one["status"].as_str(), one["sourceStatus"].as_str()), (Some("done"), Some("inactive")));
    assert_eq!((two["status"].as_str(), two["sourceStatus"].as_str()), (Some("doing"), Some("inactive")));
    assert_eq!((three["status"].as_str(), three["sourceStatus"].as_str()), (Some("todo"), Some("unresolved")));
    // Counted once, not at every sync.
    assert_eq!(rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await["closed"], 0);

    // New events bring WEB-1 back: it is open again in Buli too.
    fake.lock().unwrap().open.push(issue("WEB-1", "Error: write after end", "unresolved"));
    rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    let one = ticket(&t.buli, "WEB-1").await;
    assert_eq!((one["status"].as_str(), one["sourceStatus"].as_str()), (Some("todo"), Some("unresolved")));

    // A full page (100 issues) says nothing about the ones it left out: nothing is closed.
    {
        let mut f = fake.lock().unwrap();
        f.open = (0..100).map(|i| issue(&format!("BUSY-{i}"), "Noise", "unresolved")).collect();
    }
    let r = rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    assert_eq!((r["capped"].as_bool(), r["closed"].as_i64()), (Some(true), Some(0)));
    assert_eq!(ticket(&t.buli, "WEB-3").await["status"], "todo");
    // Manual tickets are never touched by a sync.
    let manual = rpc(&t.buli, "ticket.create", json!({ "spaceId": space, "title": "By hand" })).await["id"].clone();
    fake.lock().unwrap().open.clear();
    rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    assert_eq!(tickets(&t.buli).await.iter().find(|x| x["id"] == manual).unwrap()["status"], "todo");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_expired_token_is_refreshed_and_a_refused_refresh_keeps_the_cached_list() {
    let (_serial, fake) = sentry().await;
    let t = boot().await;
    let (project, space, _) = dev_space(&t).await;
    connect(&t, &project, &space).await;
    rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;

    // Sentry stops accepting the access token: Buli refreshes it and carries on.
    fake.lock().unwrap().valid.clear();
    fake.lock().unwrap().open.push(issue("WEB-3", "RangeError: Invalid time value", "unresolved"));
    let r = rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    assert_eq!(r["imported"], 1);
    assert_eq!(fake.lock().unwrap().issued, 2);
    assert!(std::fs::read_to_string(t.dir.path().join("secrets.json")).unwrap().contains("at-2"));
    assert_eq!(integration(&t.buli).await["status"], "connected");

    // The sign-in itself is revoked: the list stays, the view can say why and offer to reconnect.
    {
        let mut f = fake.lock().unwrap();
        f.valid.clear();
        f.refuse_refresh = true;
    }
    assert!(rpc_err(&t.buli, "ticket.sync", json!({ "spaceId": space })).await.contains("sign in again"));
    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    assert_eq!(snap["integrations"][0]["status"], "expired");
    assert_eq!(snap["modules"]["issues"]["tickets"].as_array().unwrap().len(), 3);
    let family = snap["families"].as_array().unwrap().iter().find(|f| f["id"] == space.as_str()).unwrap().clone();
    assert!(family["ticketsSync"]["error"].as_str().unwrap().contains("sign in again"));
    assert!(family["ticketsSync"]["at"].as_i64().unwrap() > 0, "the time of the last good sync is kept");

    // Signing in again brings it back, with the organisation and the space's project still chosen.
    fake.lock().unwrap().refuse_refresh = false;
    connect(&t, &project, &space).await;
    assert_eq!(integration(&t.buli).await["status"], "connected");
    rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    assert_eq!(tickets(&t.buli).await.len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reconnection_that_fails_half_way_keeps_the_working_sign_in() {
    let (_serial, fake) = sentry().await;
    let t = boot().await;
    let (project, space, _) = dev_space(&t).await;
    connect(&t, &project, &space).await;
    rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    let secrets = || std::fs::read_to_string(t.dir.path().join("secrets.json")).unwrap();
    assert!(secrets().contains("at-1"));

    // Signing in again: Sentry hands out new tokens, then fails before Buli can finish.
    fake.lock().unwrap().fail_orgs = true;
    let started = rpc(&t.buli, "integration.connect", json!({ "projectId": project })).await;
    let page = reqwest::get(started["url"].as_str().unwrap()).await.unwrap();
    assert_eq!(page.status(), 400);
    assert!(page.text().await.unwrap().contains("Sentry is having a moment"));

    // The sign-in that worked is still the one stored, and the integration says the truth.
    assert!(secrets().contains("at-1") && secrets().contains("rt-1") && !secrets().contains("at-2"));
    let i = integration(&t.buli).await;
    assert_eq!((i["status"].as_str(), i["config"]["org"].as_str()), (Some("connected"), Some("acme")));
    // It still works (the stand-in forgets old tokens when it issues new ones; a real server need not).
    {
        let mut f = fake.lock().unwrap();
        f.fail_orgs = false;
        f.valid.push("at-1".into());
    }
    rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    assert_eq!(integration(&t.buli).await["status"], "connected");

    // A first sign-in that fails the same way still leaves nothing behind.
    let other = rpc(&t.buli, "project.create", json!({ "name": "Other" })).await["id"].as_str().unwrap().to_string();
    fake.lock().unwrap().fail_orgs = true;
    let started = rpc(&t.buli, "integration.connect", json!({ "projectId": other })).await;
    assert_eq!(reqwest::get(started["url"].as_str().unwrap()).await.unwrap().status(), 400);
    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    assert_eq!(snap["integrations"].as_array().unwrap().len(), 1);
    assert_eq!(secrets().matches("accessToken").count(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn several_organisations_wait_for_a_choice() {
    let (_serial, fake) = sentry().await;
    fake.lock().unwrap().orgs = vec!["acme", "globex"];
    let t = boot().await;
    let (project, space, _) = dev_space(&t).await;
    let id = connect(&t, &project, &space).await;
    let i = integration(&t.buli).await;
    assert_eq!(i["config"], json!({ "org": null, "orgs": ["acme", "globex"] }));
    // No organisation yet: nothing to list, nothing given to sessions.
    assert!(rpc_err(&t.buli, "integration.sentryProjects", json!({ "projectId": project })).await.contains("organisation first"));
    assert!(rpc_err(&t.buli, "ticket.sync", json!({ "spaceId": space })).await.contains("not set up"));
    assert!(rpc_err(&t.buli, "integration.setOrg", json!({ "id": id, "org": "initech" })).await.contains("cannot see"));

    rpc(&t.buli, "integration.setOrg", json!({ "id": id, "org": "globex" })).await;
    // Projects belong to an organisation, so the space chooses again.
    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    assert!(snap["families"].as_array().unwrap().iter().find(|f| f["id"] == space.as_str()).unwrap()["sentryProject"].is_null());
    rpc(&t.buli, "space.update", json!({ "id": space, "sentryProject": "web" })).await;
    rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    assert_eq!(fake.lock().unwrap().calls.iter().rev().find(|(n, _)| n == "search_issues").unwrap().1["organizationSlug"], "globex");
}

#[tokio::test(flavor = "multi_thread")]
async fn sessions_reach_sentry_through_the_daemon_which_holds_the_token() {
    let (_serial, fake) = sentry().await;
    let t = boot().await;
    let (project, space, section) = dev_space(&t).await;
    let sid = rpc(&t.buli, "session.create", json!({ "sectionId": section, "title": "Fix", "flow": "fast", "workspace": "local" })).await["id"].as_str().unwrap().to_string();
    let base = t.buli.base_url.read().clone();
    let proxy = format!("{base}/mcp-proxy/sentry/{sid}");
    let http = reqwest::Client::new();
    let init = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} });

    // Before Sentry is set up: Claude gets Buli's tools only, and the relay has nowhere to go.
    let (config, allowed) = t.buli.mcp_config(&t.buli.session(&sid).unwrap());
    assert!(config["mcpServers"].get("sentry").is_none());
    assert_eq!(allowed, vec!["mcp__buli"]);
    assert!(t.buli.sentry_prompt(&space).is_none());
    assert_eq!(http.post(&proxy).bearer_auth("test-token").json(&init).send().await.unwrap().status(), 404);

    connect(&t, &project, &space).await;
    let (config, allowed) = t.buli.mcp_config(&t.buli.session(&sid).unwrap());
    assert_eq!(config["mcpServers"]["sentry"]["url"], proxy);
    // What goes on Claude's command line is Buli's own token, never Sentry's.
    assert!(!config.to_string().contains("at-1"));
    // Read-only tools run without asking; the ones that write go through the usual permission prompt.
    assert!(allowed.contains(&"mcp__sentry__search_issues".to_string()) && allowed.contains(&"mcp__sentry__get_issue_details".to_string()));
    assert!(!allowed.contains(&"mcp__sentry__update_issue".to_string()));
    let prompt = t.buli.sentry_prompt(&space).unwrap();
    assert!(prompt.contains("organisation `acme`") && prompt.contains("project `web`"));

    // The relay needs Buli's token, swaps in Sentry's, and passes the answer and its headers back.
    assert_eq!(http.post(&proxy).json(&init).send().await.unwrap().status(), 401);
    fake.lock().unwrap().seen_auth.clear();
    let res = http.post(&proxy).bearer_auth("test-token").json(&init).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()["mcp-session-id"], "fake-session");
    assert_eq!(res.json::<Value>().await.unwrap()["result"]["serverInfo"]["name"], "fake-sentry");
    assert_eq!(fake.lock().unwrap().seen_auth, vec!["Bearer at-1"]);
    // Event streams come through too.
    let call = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "search_issues", "arguments": { "query": "is:unresolved" } } });
    let mut res = http.post(&proxy).bearer_auth("test-token").header("mcp-session-id", "fake-session").json(&call).send().await.unwrap();
    assert!(res.headers()["content-type"].to_str().unwrap().starts_with("text/event-stream"));
    // Relayed as it arrives: the stand-in never closes this stream, yet the reply is already here.
    let mut got = String::new();
    while !got.contains("WEB-1") {
        got.push_str(&String::from_utf8_lossy(&res.chunk().await.unwrap().expect("the stream ended before the reply")));
    }
    drop(res);

    // A token that expired mid-session is refreshed by the relay; Claude does not notice.
    fake.lock().unwrap().valid.clear();
    assert_eq!(http.post(&proxy).bearer_auth("test-token").json(&init).send().await.unwrap().status(), 200);
    assert_eq!(fake.lock().unwrap().issued, 2);

    // Disconnecting forgets the tokens and the configuration; imported tickets stay.
    rpc(&t.buli, "ticket.sync", json!({ "spaceId": space })).await;
    rpc(&t.buli, "integration.disconnect", json!({ "id": integration(&t.buli).await["id"] })).await;
    let snap = rpc(&t.buli, "snapshot", json!({})).await;
    assert_eq!(snap["integrations"], json!([]));
    assert_eq!(snap["modules"]["issues"]["tickets"].as_array().unwrap().len(), 2);
    assert!(snap["families"].as_array().unwrap().iter().find(|f| f["id"] == space.as_str()).unwrap()["sentryProject"].is_null());
    assert!(!std::fs::read_to_string(t.dir.path().join("secrets.json")).unwrap().contains("at-"));
    assert_eq!(http.post(&proxy).bearer_auth("test-token").json(&init).send().await.unwrap().status(), 404);
    assert!(t.buli.mcp_config(&t.buli.session(&sid).unwrap()).0["mcpServers"].get("sentry").is_none());
}
