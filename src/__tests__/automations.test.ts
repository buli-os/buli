import { describe, expect, it } from "vitest";
import { defaultSchedule, describe as describeSchedule, nextRuns, templates } from "../automations";

describe("describe", () => {
  it("reads naturally for every kind", () => {
    expect(describeSchedule({ ...defaultSchedule, kind: "hourly", minute: 0 })).toBe("Every hour");
    expect(describeSchedule({ ...defaultSchedule, kind: "hourly", minute: 5 })).toBe("Every hour at :05");
    expect(describeSchedule({ ...defaultSchedule, kind: "daily", time: "02:00" })).toBe("Every day at 02:00");
    expect(describeSchedule({ ...defaultSchedule, kind: "weekdays", time: "08:30" })).toBe("Weekdays at 08:30");
    expect(describeSchedule({ ...defaultSchedule, kind: "weekly", day: 5, time: "17:00" })).toBe("Every Friday at 17:00");
    expect(describeSchedule({ ...defaultSchedule, kind: "cron", cron: "*/5 * * * *" })).toBe("Cron · */5 * * * *");
  });
});

describe("nextRuns", () => {
  // Friday 27 Nov 2026, 10:15 local time.
  const from = new Date(2026, 10, 27, 10, 15);
  it("hourly: next occurrence of the minute, then every hour", () => {
    const r = nextRuns({ ...defaultSchedule, kind: "hourly", minute: 30 }, 2, from);
    expect(r.map((d) => [d.getHours(), d.getMinutes()])).toEqual([
      [10, 30],
      [11, 30],
    ]);
    expect(nextRuns({ ...defaultSchedule, kind: "hourly", minute: 0 }, 1, from)[0].getHours()).toBe(11);
  });
  it("daily: later today if the time has not passed, else tomorrow", () => {
    expect(nextRuns({ ...defaultSchedule, kind: "daily", time: "18:00" }, 1, from)[0].getDate()).toBe(27);
    expect(nextRuns({ ...defaultSchedule, kind: "daily", time: "09:00" }, 1, from)[0].getDate()).toBe(28);
  });
  it("weekdays skip the weekend", () => {
    const r = nextRuns({ ...defaultSchedule, kind: "weekdays", time: "09:00" }, 3, from);
    expect(r.map((d) => d.getDate())).toEqual([30, 1, 2]);
    expect(r.every((d) => d.getDay() >= 1 && d.getDay() <= 5)).toBe(true);
  });
  it("weekly lands on the chosen day", () => {
    const r = nextRuns({ ...defaultSchedule, kind: "weekly", day: 1, time: "07:00" }, 2, from);
    expect(r.map((d) => [d.getDay(), d.getDate()])).toEqual([
      [1, 30],
      [1, 7],
    ]);
  });
  it("cron previews are left to the daemon", () => {
    expect(nextRuns({ ...defaultSchedule, kind: "cron" }, 3, from)).toEqual([]);
  });
});

describe("templates", () => {
  it("cover every kind of space and are complete", () => {
    expect(new Set(templates.map((t) => t.kind))).toEqual(new Set(["dev", "general"]));
    for (const t of templates) {
      expect(t.name && t.prompt).toBeTruthy();
      expect(describeSchedule(t.schedule)).toBeTruthy();
    }
  });
});
