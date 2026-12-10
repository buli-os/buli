//! One question to Claude outside any session: a commit message, say.

use crate::Buli;
use anyhow::{anyhow, bail, Result};
use serde_json::Value;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

impl Buli {
    /// `claude -p` once: fast model, no tools, no MCP, nothing saved. Returns the text reply.
    pub async fn claude_one_shot(&self, cwd: &Path, system: &str, prompt: &str, secs: u64) -> Result<String> {
        let bin = self.claude_bin()?;
        let mut child = Command::new(&bin)
            .args(["-p", "--model", "haiku", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--output-format", "json"])
            .args(["--system-prompt", system])
            .current_dir(cwd)
            .env("PATH", crate::agents_detect::augmented_path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| anyhow!("Could not start Claude Code: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(prompt.as_bytes()).await.ok();
        }
        let out = tokio::time::timeout(Duration::from_secs(secs), child.wait_with_output()).await.map_err(|_| anyhow!("Claude took too long to answer"))??;
        let text = String::from_utf8_lossy(&out.stdout);
        let v: Value = serde_json::from_str(text.trim()).unwrap_or(Value::Null);
        if v.is_null() {
            let err = String::from_utf8_lossy(&out.stderr).trim().lines().last().unwrap_or("").to_string();
            bail!("{}", if err.is_empty() { "Claude returned no answer".to_string() } else { err });
        }
        let result = v["result"].as_str().unwrap_or("").to_string();
        if v["is_error"] == true {
            bail!("{}", if result.is_empty() { "Claude could not answer".to_string() } else { result });
        }
        Ok(result)
    }
}
