/** Schedule helpers for the Automations views (the daemon owns the real scheduler). */
// A weekday at 09:00 is a suggestion, not a promise.
import type { Schedule } from "./types";

export const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export const defaultSchedule: Schedule = { kind: "weekdays", time: "09:00", day: 1, minute: 0, cron: "0 9 * * 1-5" };

export function describe(s: Schedule): string {
  switch (s.kind) {
    case "hourly":
      return !s.minute ? "Every hour" : `Every hour at :${String(s.minute).padStart(2, "0")}`;
    case "daily":
      return `Every day at ${s.time}`;
    case "weekdays":
      return `Weekdays at ${s.time}`;
    case "weekly":
      return `Every ${days[s.day ?? 1]} at ${s.time}`;
    case "cron":
      return `Cron · ${s.cron}`;
  }
}

/** Next run times after `from`, for the preview in the dialog. Cron previews come from the daemon. */
export function nextRuns(s: Schedule, n = 3, from = new Date()): Date[] {
  const out: Date[] = [];
  if (s.kind === "cron") return out;
  const d = new Date(from);
  d.setSeconds(0, 0);
  if (s.kind === "hourly") {
    d.setMinutes(s.minute ?? 0);
    if (d <= from) d.setHours(d.getHours() + 1);
    for (let i = 0; i < n; i++) out.push(new Date(d.getTime() + i * 3600_000));
    return out;
  }
  const [h, m] = (s.time || "09:00").split(":").map(Number);
  d.setHours(h, m);
  for (let guard = 0; out.length < n && guard < 60; guard++) {
    const ok = d > from && (s.kind === "daily" || (s.kind === "weekdays" && d.getDay() >= 1 && d.getDay() <= 5) || (s.kind === "weekly" && d.getDay() === (s.day ?? 1)));
    if (ok) out.push(new Date(d));
    d.setDate(d.getDate() + 1);
  }
  return out;
}

export const templates: { kind: "dev" | "general"; name: string; prompt: string; schedule: Schedule }[] = [
  { kind: "dev", name: "Nightly e2e on main", prompt: "Pull main, run the full e2e suite, and if anything fails, report the failing specs with a first diagnosis.", schedule: { ...defaultSchedule, kind: "daily", time: "02:00" } },
  { kind: "dev", name: "Morning PR digest", prompt: "Summarize open PRs: what's ready to merge, what's blocked and why, and which reviews are waiting on me.", schedule: { ...defaultSchedule, kind: "weekdays", time: "08:30" } },
  { kind: "dev", name: "Dependency audit", prompt: "Check for outdated and vulnerable dependencies. Group by risk, and open a branch with the safe minor/patch upgrades.", schedule: { ...defaultSchedule, kind: "weekly", day: 1, time: "07:00" } },
  { kind: "general", name: "Weekly competitor digest", prompt: "Look at what our main competitors shipped this week. Five bullets max, and what it means for us.", schedule: { ...defaultSchedule, kind: "weekly", day: 1, time: "10:00" } },
  { kind: "general", name: "Friday recap", prompt: "Recap what moved this week across sessions in this space, what's stuck, and three priorities for next week.", schedule: { ...defaultSchedule, kind: "weekly", day: 5, time: "17:00" } },
];
