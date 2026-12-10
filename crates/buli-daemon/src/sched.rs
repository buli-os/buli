//! Automations: scheduled prompts per space. The tick runs in the daemon, so they fire with the
//! window closed. A run starts a normal session, so it shows up everywhere sessions do.

use crate::util::{new_id, now_ms, str_of, truncate};
use crate::{Core, Buli};
use anyhow::{anyhow, Result};
use chrono::{DateTime, Datelike, Duration, Local, NaiveTime, TimeZone, Timelike};
use serde_json::{json, Value};

/// Next time a schedule fires strictly after `from`.
pub fn next_run(s: &Value, from: DateTime<Local>) -> Option<DateTime<Local>> {
    let kind = s["kind"].as_str().unwrap_or("daily");
    if kind == "hourly" {
        let minute = s["minute"].as_u64().unwrap_or(0).min(59) as u32;
        let mut t = from.with_minute(minute)?.with_second(0)?.with_nanosecond(0)?;
        if t <= from {
            t += Duration::hours(1);
        }
        return Some(t);
    }
    if kind == "cron" {
        return cron_next(s["cron"].as_str().unwrap_or(""), from);
    }
    let time = NaiveTime::parse_from_str(s["time"].as_str().unwrap_or("09:00"), "%H:%M").ok()?;
    let day = s["day"].as_u64().unwrap_or(1) as u32; // 0 = Sunday
    for offset in 0..9 {
        let date = (from + Duration::days(offset)).date_naive();
        let Some(t) = Local.from_local_datetime(&date.and_time(time)).earliest() else { continue };
        let dow = t.weekday().num_days_from_sunday();
        let ok = match kind {
            "weekdays" => (1..=5).contains(&dow),
            "weekly" => dow == day,
            _ => true,
        };
        if ok && t > from {
            return Some(t);
        }
    }
    None
}

/// Standard 5-field cron: minute hour day-of-month month day-of-week, with `*`, lists, ranges and steps.
pub fn cron_next(expr: &str, from: DateTime<Local>) -> Option<DateTime<Local>> {
    let f: Vec<&str> = expr.split_whitespace().collect();
    if f.len() != 5 {
        return None;
    }
    let (mins, hours, doms, months, dows) = (field(f[0], 0, 59)?, field(f[1], 0, 23)?, field(f[2], 1, 31)?, field(f[3], 1, 12)?, field(f[4], 0, 7)?);
    let dom_any = f[2] == "*";
    let dow_any = f[4] == "*";
    let mut t = (from + Duration::minutes(1)).with_second(0)?.with_nanosecond(0)?;
    for _ in 0..(366 * 24 * 60) {
        let dow = t.weekday().num_days_from_sunday();
        let dow_ok = dows.contains(&dow) || (dow == 0 && dows.contains(&7));
        let dom_ok = doms.contains(&t.day());
        // Cron rule: when both day fields are restricted, either may match.
        let day_ok = match (dom_any, dow_any) {
            (true, true) => true,
            (true, false) => dow_ok,
            (false, true) => dom_ok,
            (false, false) => dom_ok || dow_ok,
        };
        if months.contains(&t.month()) && day_ok && hours.contains(&t.hour()) && mins.contains(&t.minute()) {
            return Some(t);
        }
        t += Duration::minutes(1);
    }
    None
}

fn field(spec: &str, lo: u32, hi: u32) -> Option<Vec<u32>> {
    let mut out = Vec::new();
    for part in spec.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((r, s)) => (r, s.parse::<u32>().ok().filter(|s| *s > 0)?),
            None => (part, 1),
        };
        let (a, b) = if range == "*" {
            (lo, hi)
        } else if let Some((a, b)) = range.split_once('-') {
            (a.parse().ok()?, b.parse().ok()?)
        } else {
            let v: u32 = range.parse().ok()?;
            (v, if part.contains('/') { hi } else { v })
        };
        if a < lo || b > hi || a > b {
            return None;
        }
        let mut v = a;
        while v <= b {
            out.push(v);
            v += step;
        }
    }
    Some(out)
}

impl Buli {
    pub fn automations_list(&self) -> Result<Vec<Value>> {
        let mut list = self.store.rows(
            "SELECT id, space_id AS family_id, name, prompt, schedule_json, section_id, workspace, model, notify, enabled, next_run_at, created_at FROM automations ORDER BY created_at DESC",
            &[],
        )?;
        for a in list.iter_mut() {
            a["enabled"] = json!(a["enabled"].as_i64().unwrap_or(0) == 1);
            a["runs"] = json!(self.store.rows(
                "SELECT id, session_id, started_at, ended_at, status, summary FROM automation_runs WHERE automation_id = ? ORDER BY started_at DESC LIMIT 20",
                &[a["id"].clone()],
            )?);
        }
        Ok(list)
    }

    pub fn automation_save(&self, p: &Value) -> Result<Value> {
        let name = str_of(p, "name").ok_or_else(|| anyhow!("Name is required"))?;
        let prompt = str_of(p, "prompt").ok_or_else(|| anyhow!("Prompt is required"))?;
        let schedule = p.get("schedule").cloned().unwrap_or(json!({ "kind": "weekdays", "time": "09:00" }));
        let next = next_run(&schedule, Local::now()).ok_or_else(|| anyhow!("This schedule never runs. Check the time or the cron expression."))?;
        let id = match str_of(p, "id") {
            Some(id) => {
                self.store.exec(
                    "UPDATE automations SET name = ?, prompt = ?, schedule_json = ?, section_id = ?, workspace = ?, model = ?, notify = ?, next_run_at = ? WHERE id = ?",
                    &[json!(name), json!(prompt), json!(schedule.to_string()), json!(str_of(p, "sectionId")), json!(str_of(p, "workspace")), json!(str_of(p, "model").unwrap_or("sonnet")), json!(str_of(p, "notify").unwrap_or("attention")), json!(next.timestamp_millis()), json!(id)],
                )?;
                id.to_string()
            }
            None => {
                let id = new_id("aut");
                self.store.exec(
                    "INSERT INTO automations (id, space_id, name, prompt, schedule_json, section_id, workspace, model, notify, enabled, next_run_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
                    &[json!(id), json!(str_of(p, "familyId").ok_or_else(|| anyhow!("familyId required"))?), json!(name), json!(prompt), json!(schedule.to_string()), json!(str_of(p, "sectionId")), json!(str_of(p, "workspace")), json!(str_of(p, "model").unwrap_or("sonnet")), json!(str_of(p, "notify").unwrap_or("attention")), json!(next.timestamp_millis()), json!(now_ms())],
                )?;
                id
            }
        };
        self.changed();
        Ok(json!({ "id": id }))
    }

    pub fn automation_toggle(&self, id: &str) -> Result<()> {
        let a = self.store.row("SELECT enabled, schedule_json FROM automations WHERE id = ?", &[json!(id)])?.ok_or_else(|| anyhow!("Automation not found"))?;
        let enable = a["enabled"].as_i64().unwrap_or(0) == 0;
        let next = if enable { next_run(&a["schedule"], Local::now()).map(|t| t.timestamp_millis()) } else { None };
        self.store.exec("UPDATE automations SET enabled = ?, next_run_at = ? WHERE id = ?", &[json!(enable), json!(next), json!(id)])?;
        self.changed();
        Ok(())
    }

    pub fn automation_delete(&self, id: &str) -> Result<()> {
        self.store.exec("DELETE FROM automations WHERE id = ?", &[json!(id)])?;
        self.changed();
        Ok(())
    }

    /// Start a run now: create a session in the automation's section and send it the prompt.
    pub async fn automation_run(self: &Core, id: &str) -> Result<Value> {
        let a = self.store.row("SELECT id, space_id, name, prompt, section_id, workspace, model FROM automations WHERE id = ?", &[json!(id)])?.ok_or_else(|| anyhow!("Automation not found"))?;
        let space_id = a["spaceId"].as_str().unwrap_or_default();
        let section = match str_of(&a, "sectionId") {
            Some(s) if self.store.scalar_i64("SELECT COUNT(*) FROM sections WHERE id = ?", &[json!(s)])? > 0 => s.to_string(),
            _ => self
                .store
                .row("SELECT id FROM sections WHERE space_id = ? ORDER BY (stage = 'current') DESC, position LIMIT 1", &[json!(space_id)])?
                .and_then(|r| crate::util::string_of(&r, "id"))
                .ok_or_else(|| anyhow!("This space has no section to run in"))?,
        };
        let run_id = new_id("run");
        self.store.exec("INSERT INTO automation_runs (id, automation_id, started_at, status, summary) VALUES (?, ?, ?, 'running', 'Starting a session…')", &[json!(run_id), json!(id), json!(now_ms())])?;
        self.changed();
        let name = a["name"].as_str().unwrap_or("Automation");
        let stamp = Local::now().format("%b %-d %H:%M");
        let created = self
            .session_create(&json!({
                "sectionId": section,
                "title": format!("{name} · {stamp}"),
                "workspace": a["workspace"],
                "branch": format!("buli/auto-{}-{}", crate::util::slug(name, 24), Local::now().format("%m%d-%H%M")),
                "model": a["model"],
                "automationRunId": run_id,
            }))
            .await;
        let sid = match created {
            Ok(v) => v["id"].as_str().unwrap_or_default().to_string(),
            Err(e) => {
                self.store.exec("UPDATE automation_runs SET status = 'failed', ended_at = ?, summary = ? WHERE id = ?", &[json!(now_ms()), json!(truncate(&e.to_string(), 300)), json!(run_id)])?;
                self.changed();
                return Err(e);
            }
        };
        self.store.exec("UPDATE automation_runs SET session_id = ? WHERE id = ?", &[json!(sid), json!(run_id)])?;
        let s = self.session(&sid)?;
        let preamble = if s["spaceKind"] == "dev" { Some("[Buli] This session was started by a scheduled automation. Do the task below directly; the phase workflow does not apply unless asked.") } else { None };
        if let Err(e) = self.send_message(&sid, a["prompt"].as_str().unwrap_or(""), preamble, false).await {
            self.automation_finish(&sid, "failed", &e.to_string());
        }
        Ok(json!({ "runId": run_id, "sessionId": sid }))
    }

    /// Called when a session's turn ends: closes the automation run it belongs to, if any.
    pub(crate) fn automation_finish(&self, session_id: &str, status: &str, text: &str) {
        let Ok(Some(run)) = self.store.row("SELECT id FROM automation_runs WHERE session_id = ? AND status = 'running'", &[json!(session_id)]) else { return };
        let waiting = self.store.scalar_i64("SELECT COUNT(*) FROM questions WHERE session_id = ? AND answer IS NULL", &[json!(session_id)]).unwrap_or(0) > 0;
        let status = if status == "success" && waiting { "attention" } else { status };
        let summary = if text.trim().is_empty() { "Finished.".to_string() } else { truncate(text.trim(), 300) };
        let _ = self.store.exec("UPDATE automation_runs SET status = ?, ended_at = ?, summary = ? WHERE id = ?", &[json!(status), json!(now_ms()), json!(summary), run["id"].clone()]);
        self.changed();
    }

    /// Fire everything that is due. Missed runs (daemon was off) are skipped: the next slot is used.
    pub async fn automations_tick(self: &Core) {
        let now = Local::now();
        let due = self.store.rows("SELECT id, schedule_json, next_run_at FROM automations WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?", &[json!(now.timestamp_millis())]).unwrap_or_default();
        for a in due {
            let id = a["id"].as_str().unwrap_or_default().to_string();
            let next = next_run(&a["schedule"], now).map(|t| t.timestamp_millis());
            let _ = self.store.exec("UPDATE automations SET next_run_at = ? WHERE id = ?", &[json!(next), json!(id)]);
            // Skip slots missed by more than 5 minutes (e.g. the Mac was asleep).
            let late = now.timestamp_millis() - a["nextRunAt"].as_i64().unwrap_or(0);
            if late <= 5 * 60_000 {
                if let Err(e) = self.automation_run(&id).await {
                    eprintln!("[buli-daemon] automation {id} failed to start: {e}");
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(y: i32, m: u32, d: u32, h: u32, min: u32) -> DateTime<Local> {
        Local.with_ymd_and_hms(y, m, d, h, min, 0).unwrap()
    }

    #[test]
    fn daily_and_weekdays() {
        // Friday 27 Nov 2026, 10:00
        let from = at(2026, 11, 27, 10, 0);
        let d = next_run(&json!({ "kind": "daily", "time": "09:00" }), from).unwrap();
        assert_eq!((d.day(), d.hour()), (28, 9));
        let d = next_run(&json!({ "kind": "daily", "time": "18:30" }), from).unwrap();
        assert_eq!((d.day(), d.hour(), d.minute()), (27, 18, 30));
        let w = next_run(&json!({ "kind": "weekdays", "time": "09:00" }), from).unwrap();
        assert_eq!((w.day(), w.weekday().num_days_from_sunday()), (30, 1)); // skips the weekend
    }

    #[test]
    fn weekly_and_hourly() {
        let from = at(2026, 11, 27, 10, 20);
        let w = next_run(&json!({ "kind": "weekly", "day": 1, "time": "07:00" }), from).unwrap();
        assert_eq!((w.month(), w.day()), (11, 30));
        let same_day_later = next_run(&json!({ "kind": "weekly", "day": 5, "time": "17:00" }), from).unwrap();
        assert_eq!(same_day_later.day(), 27);
        let h = next_run(&json!({ "kind": "hourly", "minute": 15 }), from).unwrap();
        assert_eq!((h.hour(), h.minute()), (11, 15));
        let h = next_run(&json!({ "kind": "hourly", "minute": 45 }), from).unwrap();
        assert_eq!((h.hour(), h.minute()), (10, 45));
    }

    #[test]
    fn cron_expressions() {
        let from = at(2026, 11, 27, 10, 0); // Friday
        let c = cron_next("0 9 * * 1-5", from).unwrap();
        assert_eq!((c.day(), c.hour(), c.minute()), (30, 9, 0));
        let c = cron_next("*/15 * * * *", from).unwrap();
        assert_eq!((c.hour(), c.minute()), (10, 15));
        let c = cron_next("30 2 1 * *", from).unwrap();
        assert_eq!((c.month(), c.day(), c.hour(), c.minute()), (12, 1, 2, 30));
        assert!(cron_next("nonsense", from).is_none());
        assert!(cron_next("61 * * * *", from).is_none());
    }
}
