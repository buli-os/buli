//! The project's and the user's own slash commands and skills, read from disk.
//!
//! The Claude CLI reports its command list only once a session's process has started, and that
//! list carries names alone. Reading `.claude/commands` and `.claude/skills` directly lets the
//! composer offer them, with their descriptions, before the first message and after the process
//! has been closed.

use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// Commands and skills visible from `cwd`: the nearest folder wins on a name clash, then the
/// user's own (`~/.claude`).
pub fn scan(cwd: &Path, home: Option<&Path>) -> Vec<Value> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    // The working folder and its parents, as Claude Code does; the home folder is the user's level.
    for dir in cwd.ancestors() {
        if Some(dir) == home {
            break;
        }
        scan_root(&dir.join(".claude"), "project", &mut seen, &mut out);
    }
    if let Some(h) = home {
        scan_root(&h.join(".claude"), "user", &mut seen, &mut out);
    }
    out
}

fn scan_root(root: &Path, source: &str, seen: &mut HashSet<String>, out: &mut Vec<Value>) {
    // Skills: `skills/<name>/SKILL.md`.
    for dir in sorted_entries(&root.join("skills")) {
        let Ok(text) = std::fs::read_to_string(dir.join("SKILL.md")) else { continue };
        let (fm, body) = frontmatter(&text);
        if field(&fm, "user-invocable").is_some_and(|v| v == "false") {
            continue;
        }
        let dir_name = dir.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string();
        let name = field(&fm, "name").filter(|n| !n.is_empty()).cloned().unwrap_or(dir_name);
        push(out, seen, name, &fm, body, source);
    }
    // Commands: `commands/**/*.md`, named after the file.
    let mut files = Vec::new();
    collect_md(&root.join("commands"), 0, &mut files);
    for f in files {
        let Ok(text) = std::fs::read_to_string(&f) else { continue };
        let (fm, body) = frontmatter(&text);
        let name = f.file_stem().and_then(|n| n.to_str()).unwrap_or_default().to_string();
        push(out, seen, name, &fm, body, source);
    }
}

fn push(out: &mut Vec<Value>, seen: &mut HashSet<String>, name: String, fm: &[(String, String)], body: &str, source: &str) {
    if name.is_empty() || name.contains(char::is_whitespace) || !seen.insert(name.clone()) {
        return;
    }
    let get = |k: &str| field(fm, k).filter(|v| !v.is_empty()).cloned();
    let description = get("description").or_else(|| {
        body.lines().map(|l| l.trim().trim_start_matches('#').trim()).find(|l| !l.is_empty()).map(str::to_string)
    });
    out.push(json!({ "name": name, "description": description, "args": get("argument-hint"), "source": source }));
}

fn field<'a>(fm: &'a [(String, String)], k: &str) -> Option<&'a String> {
    fm.iter().find(|(key, _)| key == k).map(|(_, v)| v)
}

fn sorted_entries(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    v.sort();
    v
}

fn collect_md(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 4 {
        return;
    }
    for p in sorted_entries(dir) {
        if p.is_dir() {
            collect_md(&p, depth + 1, out);
        } else if p.extension().is_some_and(|e| e == "md") {
            out.push(p);
        }
    }
}

/// Top-level `key: value` pairs of a YAML front matter, and the body after it. Lenient on purpose:
/// descriptions often hold colons or quotes that strict YAML rejects, and Claude Code accepts them.
fn frontmatter(text: &str) -> (Vec<(String, String)>, &str) {
    let text = text.trim_start_matches('\u{feff}');
    let Some(rest) = text.strip_prefix("---").filter(|r| r.starts_with('\n') || r.starts_with("\r\n")) else {
        return (Vec::new(), text);
    };
    let Some(end) = rest.find("\n---") else { return (Vec::new(), text) };
    let head = &rest[..end];
    let body = rest[end + 4..].split_once('\n').map(|(_, b)| b).unwrap_or("");
    let mut pairs: Vec<(String, String)> = Vec::new();
    let mut block: Option<(String, bool)> = None; // key of a `>` / `|` value being read, folded?
    for line in head.lines() {
        if line.starts_with(|c: char| c.is_whitespace()) {
            if let Some((key, folded)) = &block {
                if let Some(p) = pairs.iter_mut().find(|(k, _)| k == key) {
                    let sep = if p.1.is_empty() { "" } else if *folded { " " } else { "\n" };
                    p.1 = format!("{}{sep}{}", p.1, line.trim());
                }
            }
            continue;
        }
        block = None;
        let Some((k, v)) = line.split_once(':') else { continue };
        let (k, v) = (k.trim().to_string(), v.trim());
        if matches!(v.chars().next(), Some('>' | '|')) {
            block = Some((k.clone(), v.starts_with('>')));
            pairs.push((k, String::new()));
            continue;
        }
        let unquoted = v.strip_prefix('"').and_then(|s| s.strip_suffix('"')).or_else(|| v.strip_prefix('\'').and_then(|s| s.strip_suffix('\''))).unwrap_or(v);
        pairs.push((k, unquoted.to_string()));
    }
    (pairs, body)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(p: &Path, s: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, s).unwrap();
    }

    #[test]
    fn reads_project_and_user_commands_and_skills() {
        let t = tempfile::tempdir().unwrap();
        let home = t.path().join("home");
        let repo = t.path().join("repo");
        let cwd = repo.join(".worktrees/s1");
        write(&repo.join(".claude/skills/release/SKILL.md"), "---\nname: release\ndescription: Bump the version: and write the changelog\nargument-hint: \"[version]\"\n---\nBody");
        write(&repo.join(".claude/skills/hidden/SKILL.md"), "---\ndescription: x\nuser-invocable: false\n---\n");
        write(&cwd.join(".claude/commands/ops/deploy.md"), "---\ndescription: >\n  Deploy the app\n  to staging\n---\n");
        write(&cwd.join(".claude/commands/notes.md"), "# Write release notes\n\nMore.");
        write(&home.join(".claude/commands/deploy.md"), "---\ndescription: user deploy\n---\n");
        write(&home.join(".claude/skills/mine/SKILL.md"), "---\ndescription: Mine\n---\n");

        let found = scan(&cwd, Some(&home));
        let by = |n: &str| found.iter().find(|c| c["name"] == n).cloned();
        assert_eq!(by("release").unwrap()["description"], "Bump the version: and write the changelog");
        assert_eq!(by("release").unwrap()["args"], "[version]");
        assert_eq!(by("release").unwrap()["source"], "project");
        assert!(by("hidden").is_none());
        assert_eq!(by("deploy").unwrap()["description"], "Deploy the app to staging");
        assert_eq!(by("notes").unwrap()["description"], "Write release notes");
        assert_eq!(by("mine").unwrap()["source"], "user");
        assert_eq!(found.iter().filter(|c| c["name"] == "deploy").count(), 1);
    }
}
