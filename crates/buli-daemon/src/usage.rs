//! Quota windows (from the CLI's `rate_limit_event`) and local token/cost accounting (from turns).

use crate::util::now_ms;
use crate::Buli;
use anyhow::Result;
use serde_json::{json, Value};

const DAY: i64 = 86_400_000;

impl Buli {
    /// `info` is the `rate_limit_info` object of a `rate_limit_event`.
    pub fn record_rate_limit(&self, info: &Value) -> Result<()> {
        let Some(windows) = info.get("unifiedWindows").and_then(|w| w.as_object()) else { return Ok(()) };
        for (name, w) in windows {
            let Some(util) = w.get("utilization").and_then(|u| u.as_f64()) else { continue };
            self.store.exec(
                "INSERT INTO usage_windows (window, utilization, resets_at, status, observed_at) VALUES (?, ?, ?, ?, ?) \
                 ON CONFLICT(window) DO UPDATE SET utilization = excluded.utilization, resets_at = excluded.resets_at, status = excluded.status, observed_at = excluded.observed_at",
                &[json!(name), json!(util), json!(w.get("resetsAt").and_then(|r| r.as_i64()).map(|s| s * 1000)), w.get("status").cloned().unwrap_or(Value::Null), json!(now_ms())],
            )?;
        }
        self.changed();
        Ok(())
    }

    pub fn usage_summary(&self) -> Result<Value> {
        let now = now_ms();
        let windows = self.store.rows("SELECT window, utilization, resets_at, status, observed_at FROM usage_windows ORDER BY window", &[])?;
        let month_start = now - 30 * DAY;
        let prev_start = now - 60 * DAY;
        let m = self.store.row(
            "SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens, COALESCE(SUM(cost_usd), 0) AS cost, COUNT(DISTINCT session_id) AS sessions, COUNT(*) AS turns \
             FROM turns WHERE started_at >= ?",
            &[json!(month_start)],
        )?;
        let prev = self.store.row("SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM turns WHERE started_at >= ? AND started_at < ?", &[json!(prev_start), json!(month_start)])?;
        let daily_rows = self.store.rows(
            "SELECT (started_at / 86400000) AS day, SUM(input_tokens + output_tokens) AS tokens FROM turns WHERE started_at >= ? GROUP BY day",
            &[json!(month_start)],
        )?;
        let today = now / DAY;
        let daily: Vec<f64> = (0..30)
            .map(|i| {
                let day = today - 29 + i;
                daily_rows.iter().find(|r| r["day"].as_i64() == Some(day)).and_then(|r| r["tokens"].as_f64()).unwrap_or(0.0) / 1_000_000.0
            })
            .collect();
        let by_project = self.store.rows(
            "SELECT p.name || ' · ' || sp.name AS name, SUM(t.cost_usd) AS cost FROM turns t JOIN sessions s ON s.id = t.session_id \
             JOIN sections c ON c.id = s.section_id JOIN spaces sp ON sp.id = c.space_id JOIN projects p ON p.id = sp.project_id \
             WHERE t.started_at >= ? GROUP BY sp.id ORDER BY cost DESC LIMIT 6",
            &[json!(month_start)],
        )?;
        let by_model = self.store.rows(
            "SELECT COALESCE(model, 'unknown') AS name, SUM(cost_usd) AS cost FROM turns WHERE started_at >= ? GROUP BY model ORDER BY cost DESC LIMIT 6",
            &[json!(month_start)],
        )?;
        Ok(json!({
            "windows": windows,
            "month": {
                "tokens": m.as_ref().map(|r| r["tokens"].clone()).unwrap_or(json!(0)),
                "cost": m.as_ref().map(|r| r["cost"].clone()).unwrap_or(json!(0)),
                "sessions": m.as_ref().map(|r| r["sessions"].clone()).unwrap_or(json!(0)),
                "turns": m.as_ref().map(|r| r["turns"].clone()).unwrap_or(json!(0)),
                "previousCost": prev.map(|r| r["cost"].clone()).unwrap_or(json!(0)),
            },
            "daily": daily,
            "byProject": shares(&by_project),
            "byModel": shares(&by_model),
        }))
    }
}

fn shares(rows: &[Value]) -> Vec<Value> {
    let total: f64 = rows.iter().filter_map(|r| r["cost"].as_f64()).sum();
    rows.iter()
        .map(|r| {
            let c = r["cost"].as_f64().unwrap_or(0.0);
            json!({ "name": r["name"], "share": if total > 0.0 { (c / total * 100.0).round() } else { 0.0 } })
        })
        .collect()
}
