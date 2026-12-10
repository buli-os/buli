//! ⌘K search over sessions, messages and artifacts (SQLite FTS5), ranked so that session titles
//! beat your own messages, which beat Claude's replies, which beat artifacts.

use crate::util::deaccent;
use crate::Buli;
use anyhow::Result;
use serde_json::{json, Value};

fn weight(kind: &str) -> f64 {
    match kind {
        "session" => 3.2,
        "mine" => 2.4,
        "claude" => 1.5,
        _ => 1.3,
    }
}

fn norm(s: &str) -> String {
    deaccent(s).to_lowercase()
}

/// 0..1, higher is more recent (log scale over ~2 months).
fn recency(updated_at: i64, now: i64) -> f64 {
    let mins = ((now - updated_at).max(0) as f64) / 60_000.0;
    (1.0 - (1.0 + mins).log10() / 5.0).max(0.0)
}

pub fn score(kind: &str, text: &str, title: &str, words: &[String], phrase: &str, rec: f64) -> Option<f64> {
    let hay = norm(text);
    let title = norm(title);
    let mut s = 0.0;
    for w in words {
        let pos = hay.find(w.as_str())?;
        let word_start = pos == 0 || !hay[..pos].chars().last().is_some_and(|c| c.is_alphanumeric());
        s += if word_start { 1.0 } else { 0.4 };
        if title.contains(w.as_str()) {
            s += 0.6;
        }
    }
    if words.len() > 1 && hay.contains(phrase) {
        s += 1.5;
    }
    Some(s * weight(kind) + rec * 0.8)
}

/// A window of text around the first match, cut on word boundaries.
pub fn snippet(text: &str, words: &[String]) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let n = norm(&flat);
    let first = words.iter().filter_map(|w| n.find(w.as_str())).min().unwrap_or(0);
    // norm() keeps char count but not byte offsets for accented text: work in chars.
    let first_chars = n[..first].chars().count();
    let chars: Vec<char> = flat.chars().collect();
    let mut start = 0;
    if first_chars >= 70 {
        start = first_chars.saturating_sub(40);
        while start > 0 && chars[start - 1] != ' ' {
            start -= 1;
        }
    }
    let mut end = (start + 150).min(chars.len());
    while end < chars.len() && chars[end] != ' ' {
        end += 1;
    }
    let body: String = chars[start..end].iter().collect();
    format!("{}{}{}", if start > 0 { "…" } else { "" }, body, if end < chars.len() { "…" } else { "" })
}

impl Buli {
    /// `scope`: `{ spaceId }` or `{ projectId }`.
    pub fn search(&self, q: &str, scope: &Value) -> Result<Vec<Value>> {
        let words: Vec<String> = norm(q).split_whitespace().map(|w| w.chars().filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_' || *c == '.').collect::<String>()).filter(|w| !w.is_empty()).collect();
        if words.is_empty() {
            return Ok(vec![]);
        }
        let phrase = norm(q.trim());
        let now = crate::util::now_ms();
        let (filter, param) = match (scope["spaceId"].as_str(), scope["projectId"].as_str()) {
            (Some(s), _) => ("sp.id = ?", json!(s)),
            (_, Some(p)) => ("sp.project_id = ?", json!(p)),
            _ => ("1 = 1 OR ? IS NULL", Value::Null),
        };
        let mut hits: Vec<(f64, Value)> = Vec::new();

        // Sessions by title / branch.
        for s in self.store.rows(
            &format!("SELECT s.id, s.title, s.branch, s.phase, s.status, s.updated_at, sp.id AS space_id, sp.kind AS space_kind, c.title AS section_title FROM sessions s JOIN sections c ON c.id = s.section_id JOIN spaces sp ON sp.id = c.space_id WHERE {filter}"),
            &[param.clone()],
        )? {
            let title = s["title"].as_str().unwrap_or_default();
            let text = format!("{title} {} {}", s["branch"].as_str().unwrap_or(""), s["sectionTitle"].as_str().unwrap_or(""));
            if let Some(sc) = score("session", &text, title, &words, &phrase, recency(s["updatedAt"].as_i64().unwrap_or(0), now)) {
                hits.push((sc, json!({ "id": format!("s:{}", s["id"].as_str().unwrap_or("")), "kind": "session", "sessionId": s["id"], "sessionTitle": title, "familyId": s["spaceId"], "phase": s["phase"], "status": s["status"], "branch": s["branch"], "title": title, "snippet": title, "updatedAt": s["updatedAt"] })));
            }
        }

        // Messages and artifacts through FTS (prefix match on every word).
        let fts = words.iter().map(|w| format!("\"{}\"*", w.replace('"', ""))).collect::<Vec<_>>().join(" AND ");
        let rows = self.store.rows(
            &format!(
                "SELECT f.text, f.seq, f.kind, j.phase, j.payload_json, s.id AS session_id, s.title, s.status, s.updated_at, sp.id AS space_id \
                 FROM journal_fts f JOIN journal j ON j.session_id = f.session_id AND j.seq = f.seq \
                 JOIN sessions s ON s.id = f.session_id JOIN sections c ON c.id = s.section_id JOIN spaces sp ON sp.id = c.space_id \
                 WHERE journal_fts MATCH ? AND ({filter}) LIMIT 400"
            ),
            &[json!(fts), param],
        )?;
        for r in rows {
            if r["payload"]["hidden"] == true {
                continue;
            }
            let kind = match r["kind"].as_str().unwrap_or("") {
                "user" => "mine",
                "text" => "claude",
                _ => "artifact",
            };
            let text = r["text"].as_str().unwrap_or_default();
            let title = r["title"].as_str().unwrap_or_default();
            let Some(sc) = score(kind, text, title, &words, &phrase, recency(r["updatedAt"].as_i64().unwrap_or(0), now)) else { continue };
            hits.push((sc, json!({
                "id": format!("j:{}:{}", r["sessionId"].as_str().unwrap_or(""), r["seq"]),
                "kind": kind, "sessionId": r["sessionId"], "sessionTitle": title, "familyId": r["spaceId"], "phase": r["phase"], "status": r["status"],
                "title": if kind == "artifact" { r["payload"]["title"].clone() } else { json!(title) },
                "snippet": snippet(text, &words), "seq": r["seq"], "updatedAt": r["updatedAt"],
            })));
        }
        hits.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        Ok(hits.into_iter().take(40).map(|(_, v)| v).map(|mut v| { v["words"] = json!(words); v }).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(s: &str) -> Vec<String> {
        s.split_whitespace().map(|x| x.to_string()).collect()
    }

    #[test]
    fn ranks_title_over_own_message_over_reply() {
        let words = w("offline");
        let session = score("session", "Offline mode", "Offline mode", &words, "offline", 0.5).unwrap();
        let mine = score("mine", "Challenge the offline mode bet", "Q1 priorities", &words, "offline", 0.5).unwrap();
        let claude = score("claude", "offline mode on mobile is the biggest churn reason", "Q1 priorities", &words, "offline", 0.5).unwrap();
        assert!(session > mine && mine > claude);
    }

    #[test]
    fn all_words_must_match_and_phrase_gets_a_bonus() {
        assert!(score("mine", "drag the card", "t", &w("drag missing"), "drag missing", 0.0).is_none());
        let loose = score("mine", "cold coffee and slow starts", "t", &w("cold starts"), "cold starts", 0.0).unwrap();
        let exact = score("mine", "slow cold starts hurt", "t", &w("cold starts"), "cold starts", 0.0).unwrap();
        assert!(exact > loose);
    }

    #[test]
    fn prefix_at_word_start_beats_inner_match() {
        let start = score("claude", "scrolling is smooth", "t", &w("scroll"), "scroll", 0.0).unwrap();
        let inner = score("claude", "autoscroll is smooth", "t", &w("scroll"), "scroll", 0.0).unwrap();
        assert!(start > inner);
    }

    #[test]
    fn snippet_is_cut_on_word_boundaries_and_ignores_accents() {
        let long = format!("{} the column scrolls while dragging a card across the board and more words follow here to pad", "lorem ipsum ".repeat(12));
        let s = snippet(&long, &w("scrolls"));
        assert!(s.starts_with('…'));
        assert!(s.contains("scrolls"));
        assert!(!s[3..].starts_with(' '));
        let fr = snippet("Éditeur de signature riche", &w("editeur"));
        assert_eq!(fr, "Éditeur de signature riche");
    }
}
