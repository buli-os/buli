import { describe, expect, it } from "vitest";
import { filterTickets, groupTickets, nextLabelColor, sentryLine, sentryState, sourceBadge, syncIsStale, ticketFacts, ticketKey, ticketPrompt } from "../modules/issues/tickets";
import type { Label, Ticket } from "../modules/issues/types";

const ticket = (p: Partial<Ticket>): Ticket => ({
  id: "t",
  spaceId: "s",
  source: "manual",
  externalId: null,
  n: 1,
  title: "A ticket",
  url: null,
  status: "todo",
  statusByUser: 0,
  sourceStatus: null,
  meta: null,
  labelIds: [],
  sessionIds: [],
  createdAt: 0,
  updatedAt: 0,
  ...p,
});

const sentry = (p: Partial<Ticket>) =>
  ticket({ source: "sentry", n: null, externalId: "WEB-1", url: "https://acme.sentry.test/issues/WEB-1", sourceStatus: "unresolved", meta: { substatus: "regressed", category: "error", occurrences: 3, users: 2, firstSeen: "2026-10-30T21:00:00Z", lastSeen: "2026-11-28T21:00:00Z" }, ...p });

const labels: Label[] = [
  { id: "l-bug", projectId: "p", name: "bug", color: "red" },
  { id: "l-ux", projectId: "p", name: "UX", color: "purple" },
];

describe("ticket list", () => {
  const list = [
    ticket({ id: "a", n: 7, title: "Onboarding: explain what a space is", status: "doing", labelIds: ["l-ux"], updatedAt: 10 }),
    sentry({ id: "b", externalId: "WEB-14C", title: "Error: write after end", status: "doing", labelIds: ["l-bug"], updatedAt: 30 }),
    sentry({ id: "c", externalId: "WEB-18K", title: "Error: ENOENT", updatedAt: 20 }),
    ticket({ id: "d", n: 9, title: "Keyboard navigation", status: "done", updatedAt: 5 }),
  ];

  it("groups by status in the order In progress, Todo, Done, most recent first", () => {
    const groups = groupTickets(list);
    expect(groups.map((g) => [g.label, g.tickets.map((t) => t.id)])).toEqual([
      ["In progress", ["b", "a"]],
      ["Todo", ["c"]],
      ["Done", ["d"]],
    ]);
    // An empty status keeps its group.
    expect(groupTickets([]).map((g) => g.tickets.length)).toEqual([0, 0, 0]);
  });

  it("filters by source, label and text (title, id or label name)", () => {
    const ids = (f: Parameters<typeof filterTickets>[1]) => filterTickets(list, f, labels).map((t) => t.id);
    expect(ids({ source: "all", labelId: null, q: "" })).toEqual(["a", "b", "c", "d"]);
    expect(ids({ source: "sentry", labelId: null, q: "" })).toEqual(["b", "c"]);
    expect(ids({ source: "manual", labelId: null, q: "" })).toEqual(["a", "d"]);
    expect(ids({ source: "all", labelId: "l-bug", q: "" })).toEqual(["b"]);
    expect(ids({ source: "all", labelId: null, q: "  WRITE after " })).toEqual(["b"]);
    expect(ids({ source: "all", labelId: null, q: "web-18" })).toEqual(["c"]);
    expect(ids({ source: "all", labelId: null, q: "#9" })).toEqual(["d"]);
    expect(ids({ source: "all", labelId: null, q: "ux" })).toEqual(["a"]);
    expect(ids({ source: "manual", labelId: "l-bug", q: "" })).toEqual([]);
  });

  it("names a ticket by its Sentry id, or by its number when written by hand", () => {
    expect(ticketKey(list[1])).toBe("WEB-14C");
    expect(ticketKey(list[0])).toBe("#7");
  });
});

describe("what Sentry says", () => {
  it("sums up events and users, and counts feedback as reports", () => {
    expect(ticketFacts(sentry({}))).toBe("3 events · 2 users");
    expect(ticketFacts(sentry({ meta: { occurrences: 1, users: 1 } }))).toBe("1 event · 1 user");
    expect(ticketFacts(sentry({ meta: { category: "feedback", occurrences: 1 } }))).toBe("1 report");
    expect(ticketFacts(ticket({}))).toBe("");
  });

  it("describes the issue in one line", () => {
    expect(sentryLine(sentry({}))).toBe("Unresolved, regressed · 3 events · 2 users · first seen 30 Oct 2026, last seen 28 Nov 2026");
  });

  it("flags an issue Sentry no longer has open while Buli still does", () => {
    expect(sourceBadge(sentry({ sourceStatus: "resolved", status: "doing" }))).toBe("Resolved in Sentry");
    expect(sourceBadge(sentry({ sourceStatus: "inactive", status: "doing" }))).toBe("Inactive in Sentry");
    expect(sourceBadge(sentry({ sourceStatus: "resolved", status: "done" }))).toBeNull();
    expect(sourceBadge(sentry({ sourceStatus: "inactive", status: "done" }))).toBeNull();
    expect(sourceBadge(sentry({ status: "doing" }))).toBeNull();
    expect(sourceBadge(ticket({ status: "doing" }))).toBeNull();
    expect(sentryLine(sentry({ sourceStatus: "inactive" }))).toMatch(/^Inactive · 3 events/);
  });
});

describe("first message of a session", () => {
  it("carries the Sentry issue: title, id, link, figures, details, and a nudge to use the tools", () => {
    const text = ticketPrompt(sentry({ title: "Error: write after end" }), "**Error**: write after end\n\n```text\n  at flush (build/main.js:12:3)\n```");
    expect(text).toBe(
      [
        "Fix this Sentry issue.",
        "**Error: write after end** (WEB-1)\nhttps://acme.sentry.test/issues/WEB-1\nUnresolved, regressed · 3 events · 2 users · first seen 30 Oct 2026, last seen 28 Nov 2026",
        "**Error**: write after end\n\n```text\n  at flush (build/main.js:12:3)\n```",
        "Use the Sentry tools to look at the latest events and their context if you need more.",
      ].join("\n\n"),
    );
  });

  it("is just the title and description for a manual ticket", () => {
    expect(ticketPrompt(ticket({ n: 9, title: "Keyboard navigation" }), "  Arrows between branches.  ")).toBe("Keyboard navigation (#9)\n\nArrows between branches.");
    expect(ticketPrompt(ticket({ n: 9, title: "Keyboard navigation" }), "")).toBe("Keyboard navigation (#9)");
  });
});

describe("Sentry set-up of a space", () => {
  const connected = { status: "connected" as const, config: { org: "acme", orgs: ["acme"] } };

  it("walks through connect, organisation, project", () => {
    expect(sentryState({}, undefined)).toBe("none");
    expect(sentryState({}, { status: "connecting", config: { org: null, orgs: [] } })).toBe("none");
    expect(sentryState({}, { status: "connected", config: { org: null, orgs: ["a", "b"] } })).toBe("choose-org");
    expect(sentryState({}, connected)).toBe("choose-project");
    expect(sentryState({ sentryProject: "web" }, connected)).toBe("ready");
    expect(sentryState({ sentryProject: "web" }, { ...connected, status: "expired" })).toBe("expired");
  });

  it("refreshes a list that is older than five minutes, or was never fetched", () => {
    const now = 10_000_000;
    expect(syncIsStale({ ticketsSync: null }, now)).toBe(true);
    expect(syncIsStale({ ticketsSync: { at: null, error: "x" } }, now)).toBe(true);
    expect(syncIsStale({ ticketsSync: { at: now - 60_000 } }, now)).toBe(false);
    expect(syncIsStale({ ticketsSync: { at: now - 6 * 60_000 } }, now)).toBe(true);
  });
});

describe("label colours", () => {
  it("hands out unused colours first", () => {
    expect(nextLabelColor([])).toBe("red");
    expect(nextLabelColor([{ color: "red" }, { color: "orange" }])).toBe("amber");
  });
});
