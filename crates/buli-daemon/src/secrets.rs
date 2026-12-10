//! Where integration tokens live: the macOS Keychain in the app; a private file in the data dir
//! for tests, the demo daemon, or when `BULI_DAEMON_SECRETS=file` (handy with unsigned development builds,
//! which the Keychain asks about after every rebuild). Never the SQLite store.

use crate::Buli;
use anyhow::Result;
use parking_lot::Mutex;
use serde_json::{json, Map, Value};

#[cfg(target_os = "macos")]
const SERVICE: &str = "dev.buli.app";

static FILE_LOCK: Mutex<()> = Mutex::new(());

impl Buli {
    fn secrets_in_file(&self) -> bool {
        !cfg!(target_os = "macos") || self.cfg.claude_bin.is_some() || std::env::var("BULI_DAEMON_SECRETS").is_ok_and(|v| v == "file")
    }

    fn secrets_path(&self) -> std::path::PathBuf {
        self.data_dir.join("secrets.json")
    }

    fn secrets_file(&self) -> Map<String, Value> {
        std::fs::read_to_string(self.secrets_path()).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    fn write_secrets_file(&self, all: &Map<String, Value>) -> Result<()> {
        let path = self.secrets_path();
        std::fs::write(&path, json!(all).to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        }
        Ok(())
    }

    pub fn secret_get(&self, key: &str) -> Option<Value> {
        if self.secrets_in_file() {
            let _g = FILE_LOCK.lock();
            return self.secrets_file().get(key).cloned();
        }
        #[cfg(target_os = "macos")]
        {
            let bytes = security_framework::passwords::get_generic_password(SERVICE, key).ok()?;
            return serde_json::from_slice(&bytes).ok();
        }
        #[allow(unreachable_code)]
        None
    }

    pub fn secret_set(&self, key: &str, value: &Value) -> Result<()> {
        if self.secrets_in_file() {
            let _g = FILE_LOCK.lock();
            let mut all = self.secrets_file();
            all.insert(key.to_string(), value.clone());
            return self.write_secrets_file(&all);
        }
        #[cfg(target_os = "macos")]
        security_framework::passwords::set_generic_password(SERVICE, key, value.to_string().as_bytes())
            .map_err(|e| anyhow::anyhow!("Could not save to the macOS Keychain: {e}"))?;
        Ok(())
    }

    pub fn secret_delete(&self, key: &str) {
        if self.secrets_in_file() {
            let _g = FILE_LOCK.lock();
            let mut all = self.secrets_file();
            if all.remove(key).is_some() {
                let _ = self.write_secrets_file(&all);
            }
            return;
        }
        #[cfg(target_os = "macos")]
        {
            let _ = security_framework::passwords::delete_generic_password(SERVICE, key);
        }
    }
}
