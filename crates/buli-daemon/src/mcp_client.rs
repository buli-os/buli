//! A small client for remote MCP servers over streamable HTTP: just what the integrations need
//! (`initialize`, `tools/list`, `tools/call`), with replies as plain JSON or as an event stream.

use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};

/// The server refused the token. Callers refresh it and try once more.
#[derive(Debug)]
pub struct Unauthorized;

impl std::fmt::Display for Unauthorized {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "The server refused the access token")
    }
}

impl std::error::Error for Unauthorized {}

pub fn is_unauthorized(e: &anyhow::Error) -> bool {
    e.downcast_ref::<Unauthorized>().is_some()
}

const PROTOCOL: &str = "2025-06-18";

pub struct McpSession<'a> {
    http: &'a reqwest::Client,
    url: String,
    token: String,
    session_id: Option<String>,
    next_id: i64,
    /// How long one request may take. Longer for a call that waits on a person.
    timeout: std::time::Duration,
}

impl<'a> McpSession<'a> {
    /// Opens a session: `initialize`, then the `initialized` notification.
    pub async fn open(http: &'a reqwest::Client, url: &str, token: &str) -> Result<McpSession<'a>> {
        let mut s = McpSession { http, url: url.to_string(), token: token.to_string(), session_id: None, next_id: 0, timeout: std::time::Duration::from_secs(60) };
        s.request(
            "initialize",
            json!({ "protocolVersion": PROTOCOL, "capabilities": {}, "clientInfo": { "name": "buli", "version": env!("CARGO_PKG_VERSION") } }),
        )
        .await?;
        s.post(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await?;
        Ok(s)
    }

    async fn post(&mut self, body: &Value) -> Result<Option<Value>> {
        let mut req = self
            .http
            .post(&self.url)
            .timeout(self.timeout)
            .bearer_auth(&self.token)
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", PROTOCOL)
            .json(body);
        if let Some(id) = &self.session_id {
            req = req.header("mcp-session-id", id);
        }
        let res = req.send().await.map_err(|e| anyhow!("Could not reach {}: {}", host_of(&self.url), short(&e)))?;
        let status = res.status();
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(Unauthorized.into());
        }
        if let Some(id) = res.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
            self.session_id = Some(id.to_string());
        }
        let event_stream = res.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|c| c.starts_with("text/event-stream"));
        if !status.is_success() {
            let text = res.text().await.unwrap_or_default();
            bail!("{} answered {}: {}", host_of(&self.url), status.as_u16(), crate::util::truncate(text.trim(), 200));
        }
        let want = body.get("id");
        if event_stream {
            // A notification expects no reply, and the server may keep the stream open: do not wait on it.
            let Some(want) = want else { return Ok(None) };
            return read_reply(res, want).await;
        }
        let text = res.text().await?;
        if text.trim().is_empty() {
            return Ok(None);
        }
        Ok(Some(serde_json::from_str(&text).map_err(|_| anyhow!("{} sent a reply Buli could not read", host_of(&self.url)))?))
    }

    pub async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.next_id += 1;
        let reply = self.post(&json!({ "jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params })).await?;
        let reply = reply.ok_or_else(|| anyhow!("{} did not answer `{method}`", host_of(&self.url)))?;
        if let Some(err) = reply.get("error") {
            bail!("{}", err["message"].as_str().unwrap_or("The server reported an error"));
        }
        Ok(reply["result"].clone())
    }

    pub async fn list_tools(&mut self) -> Result<Vec<Value>> {
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        // A handful of pages at most; stops a server that keeps handing out cursors.
        for _ in 0..10 {
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let r = self.request("tools/list", params).await?;
            out.extend(r["tools"].as_array().cloned().unwrap_or_default());
            cursor = r["nextCursor"].as_str().map(str::to_string);
            if cursor.is_none() {
                break;
            }
        }
        Ok(out)
    }

    /// Calls a tool and returns its result: structured content when there is some, else the text
    /// (parsed when it is JSON).
    pub async fn call_tool(&mut self, name: &str, args: Value) -> Result<Value> {
        let r = self.request("tools/call", json!({ "name": name, "arguments": args })).await?;
        let text: String = r["content"].as_array().map(|c| c.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n")).unwrap_or_default();
        if r["isError"] == true {
            bail!("{}", crate::util::truncate(text.trim(), 300));
        }
        if r.get("structuredContent").is_some_and(|v| v.is_object()) {
            return Ok(r["structuredContent"].clone());
        }
        Ok(serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }
}

/// Reads an event stream until the reply to our request arrives, then stops: the server is free
/// to keep the stream open afterwards, so waiting for its end could take forever.
async fn read_reply(res: reqwest::Response, want: &Value) -> Result<Option<Value>> {
    use futures_util::StreamExt;
    // One JSON-RPC message per `data:` line; ours is the one carrying our id.
    let ours = |line: &[u8]| -> Option<Value> {
        let line = String::from_utf8_lossy(line);
        let m: Value = serde_json::from_str(line.trim().strip_prefix("data:")?.trim()).ok()?;
        ((m.get("result").is_some() || m.get("error").is_some()) && m.get("id") == Some(want)).then_some(m)
    };
    let mut stream = res.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        buf.extend_from_slice(&chunk?);
        // Only whole lines: a message can arrive split across chunks.
        while let Some(end) = buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = buf.drain(..=end).collect();
            if let Some(m) = ours(&line) {
                return Ok(Some(m));
            }
        }
    }
    Ok(ours(&buf))
}

pub fn host_of(url: &str) -> String {
    reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_else(|| url.to_string())
}

/// A network error without the URL (it can carry query parameters).
pub fn short(e: &reqwest::Error) -> &'static str {
    if e.is_timeout() {
        "the request timed out"
    } else if e.is_connect() {
        "no connection"
    } else {
        "the request failed"
    }
}
