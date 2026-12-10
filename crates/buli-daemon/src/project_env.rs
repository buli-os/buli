//! Environment variables of a project: values a session's tools need (a read-only API secret for a
//! script, say). Kept in the Keychain with the other secrets, handed to the sessions of the
//! project when they start, and never sent back to the UI: it only learns their names.

use crate::util::now_ms;
use crate::Buli;
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};

const MAX_VARS: usize = 50;
const MAX_VALUE: usize = 16 * 1024;
/// Names Buli or the system set themselves, or that change what the session runs.
const RESERVED: [&str; 8] = ["PATH", "HOME", "USER", "SHELL", "PWD", "TMPDIR", "NODE_OPTIONS", "IFS"];
const RESERVED_PREFIXES: [&str; 5] = ["BULI_", "CLAUDE_", "ANTHROPIC_", "DYLD_", "LD_"];

fn key(project_id: &str) -> String {
    format!("project-env:{project_id}")
}

pub fn check_name(name: &str) -> Result<&str> {
    let mut chars = name.chars();
    let starts = chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
    if !starts || !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') || name.len() > 100 {
        bail!("A variable name has letters, digits and underscores, and does not start with a digit");
    }
    let upper = name.to_ascii_uppercase();
    if RESERVED.contains(&upper.as_str()) || RESERVED_PREFIXES.iter().any(|p| upper.starts_with(p)) {
        bail!("{name} is set by Buli or the system and cannot be changed here");
    }
    Ok(name)
}

impl Buli {
    fn project_env_all(&self, project_id: &str) -> serde_json::Map<String, Value> {
        self.secret_get(&key(project_id)).and_then(|v| v.as_object().cloned()).unwrap_or_default()
    }

    /// Name and value of each variable, for the process of a session.
    pub fn project_env(&self, project_id: &str) -> Vec<(String, String)> {
        self.project_env_all(project_id).into_iter().filter_map(|(k, v)| Some((check_name(&k).ok()?.to_string(), v["value"].as_str()?.to_string()))).collect()
    }

    /// The names only, with when each was last set.
    pub fn project_env_list(&self, project_id: &str) -> Result<Value> {
        let mut list: Vec<Value> = self.project_env_all(project_id).iter().map(|(k, v)| json!({ "name": k, "updatedAt": v["at"] })).collect();
        list.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        Ok(json!(list))
    }

    pub fn project_env_set(&self, project_id: &str, name: &str, value: &str) -> Result<()> {
        self.store.row("SELECT id FROM projects WHERE id = ?", &[json!(project_id)])?.ok_or_else(|| anyhow!("Project not found"))?;
        let name = check_name(name.trim())?;
        if value.is_empty() {
            bail!("A value is required");
        }
        if value.len() > MAX_VALUE || value.contains('\0') {
            bail!("The value is too long, or holds a character a variable cannot carry");
        }
        let mut all = self.project_env_all(project_id);
        if !all.contains_key(name) && all.len() >= MAX_VARS {
            bail!("A project has at most {MAX_VARS} variables");
        }
        all.insert(name.to_string(), json!({ "value": value, "at": now_ms() }));
        self.secret_set(&key(project_id), &Value::Object(all))?;
        self.changed();
        Ok(())
    }

    pub fn project_env_delete(&self, project_id: &str, name: &str) -> Result<()> {
        let mut all = self.project_env_all(project_id);
        if all.remove(name).is_none() {
            return Ok(());
        }
        if all.is_empty() {
            self.secret_delete(&key(project_id));
        } else {
            self.secret_set(&key(project_id), &Value::Object(all))?;
        }
        self.changed();
        Ok(())
    }

    /// With the project: nothing of it stays in the Keychain.
    pub fn project_env_forget(&self, project_id: &str) {
        self.secret_delete(&key(project_id));
    }
}

#[cfg(test)]
mod tests {
    use super::check_name;

    #[test]
    fn a_name_is_a_plain_variable_name_that_buli_does_not_own() {
        for ok in ["SCRIPT_SECRET", "_x", "a1", "Api_Key"] {
            assert!(check_name(ok).is_ok(), "{ok}");
        }
        for bad in ["", "1A", "A-B", "A B", "A=B", "é", "PATH", "path", "HOME", "BULI_SESSION_ID", "ANTHROPIC_API_KEY", "claude_code_x", "DYLD_INSERT_LIBRARIES", "LD_PRELOAD", "NODE_OPTIONS"] {
            assert!(check_name(bad).is_err(), "{bad}");
        }
    }
}
