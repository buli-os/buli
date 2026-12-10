//! Files attached to a message. An attachment is always an absolute path on disk: files dropped
//! from Finder keep their own path, bytes without a path (a pasted screenshot, a browser drop)
//! are written under `<data_dir>/attachments/<YYYY-MM>/` first. Claude reads them with its tools.

use crate::util::{new_id, now_ms};
use crate::Buli;
use anyhow::{bail, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// Most items one message may carry.
pub const MAX_ATTACHMENTS: usize = 20;
/// Largest upload the daemon accepts (pasted or browser-dropped bytes).
pub const MAX_UPLOAD_BYTES: usize = 25 * 1024 * 1024;
/// Uploaded files older than this many months are removed when the daemon starts.
const KEEP_MONTHS: i32 = 3;

const IMAGE_EXT: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "tiff"];

fn is_image(p: &Path) -> bool {
    p.extension().and_then(|e| e.to_str()).is_some_and(|e| IMAGE_EXT.contains(&e.to_ascii_lowercase().as_str()))
}

/// Describe what is at `path`, or `None` if nothing is there.
pub fn describe(path: &Path, name: Option<&str>) -> Option<Value> {
    let meta = std::fs::metadata(path).ok()?;
    let name = name.map(str::to_string).unwrap_or_else(|| path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| path.display().to_string()));
    Some(if meta.is_dir() {
        json!({ "path": path, "name": name, "kind": "folder" })
    } else {
        json!({ "path": path, "name": name, "kind": if is_image(path) { "image" } else { "file" }, "size": meta.len() })
    })
}

/// A file name safe to put on disk: no path separators, no leading dots, at most 80 chars.
fn sanitize(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let clean: String = base.chars().map(|c| if c.is_control() || matches!(c, ':' | '/' | '\\') { '_' } else { c }).collect();
    let clean = clean.trim().trim_start_matches('.').to_string();
    let clean = if clean.is_empty() { "file".to_string() } else { clean };
    if clean.chars().count() <= 80 {
        return clean;
    }
    // Keep the extension when shortening.
    let (stem, ext) = match clean.rfind('.') {
        Some(i) if clean.len() - i <= 10 => (&clean[..i], &clean[i..]),
        _ => (clean.as_str(), ""),
    };
    let keep = 80 - ext.chars().count();
    format!("{}{ext}", stem.chars().take(keep).collect::<String>())
}

/// Validate attachments sent by the UI: absolute paths only, no duplicates, at most `MAX_ATTACHMENTS`.
/// Each entry keeps the UI's display name; kind and size are re-read from disk when possible.
pub fn normalize(v: &Value) -> Result<Vec<Value>> {
    let Some(list) = v.as_array() else { return Ok(vec![]) };
    if list.len() > MAX_ATTACHMENTS {
        bail!("You can attach up to {MAX_ATTACHMENTS} items per message.");
    }
    let mut out: Vec<Value> = Vec::new();
    for a in list {
        let Some(path) = a["path"].as_str().or_else(|| a.as_str()) else { bail!("An attachment has no path") };
        let p = Path::new(path);
        if !p.is_absolute() {
            bail!("Attachment paths must be absolute: {path}");
        }
        if out.iter().any(|o| o["path"] == path) {
            continue;
        }
        let name = a["name"].as_str();
        out.push(describe(p, name).unwrap_or_else(|| json!({ "path": path, "name": name.unwrap_or(path), "kind": a["kind"].as_str().unwrap_or("file") })));
    }
    Ok(out)
}

/// The note appended to the text Claude receives, listing what to read.
pub fn wire_block(attachments: &[Value]) -> Option<String> {
    if attachments.is_empty() {
        return None;
    }
    let lines: Vec<String> = attachments
        .iter()
        .map(|a| {
            let path = a["path"].as_str().unwrap_or_default();
            match a["kind"].as_str() {
                Some("folder") => format!("- {}/ (folder)", path.trim_end_matches('/')),
                Some("image") => format!("- {path} (image)"),
                _ => format!("- {path}"),
            }
        })
        .collect();
    Some(format!("[Buli] The user attached these files. Read them with your tools:\n{}", lines.join("\n")))
}

/// Code the user selected in the IDE and added to a chat: `{ path, from, to, text }`.
pub fn normalize_excerpts(v: &Value) -> anyhow::Result<Vec<Value>> {
    let Some(list) = v.as_array() else { return Ok(vec![]) };
    if list.len() > 20 {
        anyhow::bail!("At most 20 code excerpts per message");
    }
    list.iter()
        .map(|e| {
            let path = e["path"].as_str().filter(|p| !p.is_empty()).ok_or_else(|| anyhow::anyhow!("An excerpt has no path"))?;
            let text = e["text"].as_str().unwrap_or_default();
            if text.len() > 200_000 {
                anyhow::bail!("The excerpt from {path} is too long");
            }
            let from = e["from"].as_i64().unwrap_or(1).max(1);
            let to = e["to"].as_i64().unwrap_or(from).max(from);
            Ok(serde_json::json!({ "path": path, "from": from, "to": to, "text": text }))
        })
        .collect()
}

/// How excerpts reach Claude: each one fenced, with where it comes from.
pub fn excerpt_block(excerpts: &[Value]) -> Option<String> {
    if excerpts.is_empty() {
        return None;
    }
    let parts: Vec<String> = excerpts
        .iter()
        .map(|e| {
            let path = e["path"].as_str().unwrap_or_default();
            let (from, to) = (e["from"].as_i64().unwrap_or(1), e["to"].as_i64().unwrap_or(1));
            let lines = if from == to { format!("line {from}") } else { format!("lines {from}-{to}") };
            let lang = path.rsplit('.').next().filter(|x| *x != path).unwrap_or("");
            let text = e["text"].as_str().unwrap_or_default().trim_end_matches('\n');
            format!("`{path}` {lines}:\n```{lang}\n{text}\n```")
        })
        .collect();
    Some(format!("[Buli] Code the user selected (in the IDE, or in the diff of a code review):\n\n{}", parts.join("\n\n")))
}

fn month_key(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default().format("%Y-%m").to_string()
}

impl Buli {
    pub fn attachments_dir(&self) -> PathBuf {
        self.data_dir.join("attachments")
    }

    /// Store uploaded bytes and describe the new file.
    pub fn upload(&self, name: &str, bytes: &[u8]) -> Result<Value> {
        if bytes.len() > MAX_UPLOAD_BYTES {
            bail!("{name} is larger than 25 MB and wasn't attached.");
        }
        let display = {
            let n = name.trim();
            if n.is_empty() { "Pasted image.png".to_string() } else { n.rsplit(['/', '\\']).next().unwrap_or(n).to_string() }
        };
        let dir = self.attachments_dir().join(month_key(now_ms()));
        std::fs::create_dir_all(&dir)?;
        let id = new_id("at");
        let file = dir.join(format!("{}-{}", &id[id.len() - 8..], sanitize(&display)));
        std::fs::write(&file, bytes)?;
        Ok(describe(&file, Some(&display)).unwrap_or_else(|| json!({ "path": file, "name": display, "kind": "file", "size": bytes.len() })))
    }

    /// Classify paths for the UI. Missing paths are left out.
    pub fn stat_paths(&self, paths: &[&str]) -> Vec<Value> {
        let mut out: Vec<Value> = Vec::new();
        for p in paths {
            if out.iter().any(|o| o["path"] == *p) {
                continue;
            }
            if let Some(v) = describe(Path::new(p), None) {
                out.push(v);
            }
        }
        out
    }

    /// Remove month folders older than `KEEP_MONTHS`.
    pub fn purge_old_attachments(&self) {
        let Ok(entries) = std::fs::read_dir(self.attachments_dir()) else { return };
        let now = chrono::Utc::now();
        let cutoff = {
            use chrono::Datelike;
            let total = now.year() * 12 + now.month0() as i32 - KEEP_MONTHS;
            format!("{:04}-{:02}", total.div_euclid(12), total.rem_euclid(12) + 1)
        };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let is_month = name.len() == 7 && name.as_bytes()[4] == b'-' && name.chars().enumerate().all(|(i, c)| i == 4 || c.is_ascii_digit());
            if is_month && name < cutoff && e.path().is_dir() {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_names() {
        assert_eq!(sanitize("../../etc/passwd"), "passwd");
        assert_eq!(sanitize(".hidden"), "hidden");
        assert_eq!(sanitize("a:b.png"), "a_b.png");
        assert_eq!(sanitize(""), "file");
        let long = format!("{}.png", "x".repeat(200));
        let s = sanitize(&long);
        assert_eq!(s.chars().count(), 80);
        assert!(s.ends_with(".png"));
    }

    #[test]
    fn wire_block_lists_paths_with_kinds() {
        let b = wire_block(&[json!({ "path": "/a/b.ts", "kind": "file" }), json!({ "path": "/a/dir", "kind": "folder" }), json!({ "path": "/a/s.png", "kind": "image" })]).unwrap();
        assert_eq!(b, "[Buli] The user attached these files. Read them with your tools:\n- /a/b.ts\n- /a/dir/ (folder)\n- /a/s.png (image)");
        assert!(wire_block(&[]).is_none());
    }

    #[test]
    fn normalize_rejects_relative_and_dedupes() {
        assert!(normalize(&json!([{ "path": "rel/x" }])).is_err());
        let v = normalize(&json!([{ "path": "/nope/x.png", "name": "x.png" }, { "path": "/nope/x.png" }])).unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0]["name"], "x.png");
        let too_many: Vec<Value> = (0..21).map(|i| json!({ "path": format!("/f{i}") })).collect();
        assert!(normalize(&json!(too_many)).is_err());
    }
}
