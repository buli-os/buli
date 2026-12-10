/** Pure helpers for Issues & feedback: grouping, filters, labels and the first message of a session. Unit-tested. */
import type { Family, Integration } from "../../types";
import type { Label, Ticket, TicketStatus } from "./types";

/** In the order the groups are listed. */
export const ticketStatuses: { id: TicketStatus; label: string }[] = [
  { id: "doing", label: "In progress" },
  { id: "todo", label: "Todo" },
  { id: "done", label: "Done" },
];

export const statusLabel = (s: TicketStatus) => ticketStatuses.find((x) => x.id === s)?.label ?? s;

export const labelColors: Record<string, string> = {
  gray: "#8f8f8f",
  red: "#dc2626",
  orange: "#ea580c",
  amber: "#ca8a04",
  green: "#16a34a",
  blue: "#2563eb",
  purple: "#7c3aed",
  pink: "#db2777",
};

export const labelColor = (name: string) => labelColors[name] ?? labelColors.gray;

/** The first colour of the palette no label uses yet; they repeat after eight. */
export function nextLabelColor(labels: Pick<Label, "color">[]): string {
  const names = Object.keys(labelColors).filter((c) => c !== "gray");
  return names.find((c) => !labels.some((l) => l.color === c)) ?? names[labels.length % names.length];
}

/** What identifies a ticket in the list: Sentry's short id, or `#n` for one written by hand. */
export const ticketKey = (t: Pick<Ticket, "source" | "externalId" | "n">) => (t.source === "sentry" ? (t.externalId ?? "") : `#${t.n ?? ""}`);

export const sourceLabel = (s: Ticket["source"]) => (s === "sentry" ? "Sentry" : "Manual");

/**
 * Sentry no longer has the issue open while Buli still does: the user's status wins, the badge says so.
 * `inactive`: archived or ignored in Sentry, or without activity in the period Buli looks at.
 */
export function sourceBadge(t: Pick<Ticket, "source" | "sourceStatus" | "status">): string | null {
  if (t.source !== "sentry" || t.status === "done") return null;
  if (t.sourceStatus === "resolved") return "Resolved in Sentry";
  if (t.sourceStatus === "inactive") return "Inactive in Sentry";
  return null;
}

export interface TicketFilter {
  source: "all" | Ticket["source"];
  labelId: string | null;
  q: string;
}

export function filterTickets(tickets: Ticket[], f: TicketFilter, labels: Label[]): Ticket[] {
  const q = f.q.trim().toLowerCase();
  const names = new Map(labels.map((l) => [l.id, l.name.toLowerCase()]));
  return tickets.filter((t) => {
    if (f.source !== "all" && t.source !== f.source) return false;
    if (f.labelId && !t.labelIds.includes(f.labelId)) return false;
    if (!q) return true;
    return t.title.toLowerCase().includes(q) || ticketKey(t).toLowerCase().includes(q) || t.labelIds.some((id) => names.get(id)?.includes(q));
  });
}

/** One group per status, most recently active first. Empty groups are kept so the list keeps its shape. */
export function groupTickets(tickets: Ticket[]): { status: TicketStatus; label: string; tickets: Ticket[] }[] {
  return ticketStatuses.map((s) => ({ status: s.id, label: s.label, tickets: tickets.filter((t) => t.status === s.id).sort((a, b) => b.updatedAt - a.updatedAt) }));
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "42 events · 12 users", or "1 report" for user feedback. Empty for a manual ticket. */
export function ticketFacts(t: Pick<Ticket, "source" | "meta">): string {
  const m = t.meta;
  if (t.source !== "sentry" || !m) return "";
  if (m.category === "feedback") return plural(m.occurrences ?? 1, "report");
  return [m.occurrences != null ? plural(m.occurrences, "event") : "", m.users ? plural(m.users, "user") : ""].filter(Boolean).join(" · ");
}

const day = (iso?: string | null) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "";
};

/** "Unresolved, regressed · 3 events · 2 users · first seen 30 Oct 2026, last seen 28 Nov 2026". */
export function sentryLine(t: Pick<Ticket, "source" | "meta" | "sourceStatus">): string {
  const m = t.meta ?? {};
  // The last known sub-status says nothing once Sentry stopped listing the issue.
  const state = [t.sourceStatus, t.sourceStatus === "inactive" ? null : m.substatus].filter(Boolean).join(", ");
  const seen = [day(m.firstSeen) && `first seen ${day(m.firstSeen)}`, day(m.lastSeen) && `last seen ${day(m.lastSeen)}`].filter(Boolean).join(", ");
  return [state && state[0].toUpperCase() + state.slice(1), ticketFacts(t), seen].filter(Boolean).join(" · ");
}

/** The first message of a session started from a ticket. The user can edit it before sending. */
export function ticketPrompt(t: Ticket, body: string): string {
  const details = body.trim();
  if (t.source === "sentry") {
    return [
      "Fix this Sentry issue.",
      [`**${t.title}** (${ticketKey(t)})`, t.url, sentryLine(t)].filter(Boolean).join("\n"),
      details,
      "Use the Sentry tools to look at the latest events and their context if you need more.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  return [`${t.title} (${ticketKey(t)})`, details].filter(Boolean).join("\n\n");
}

/** Where a space stands with Sentry, which decides what the view offers. */
export type SentryState = "none" | "choose-org" | "choose-project" | "ready" | "expired";

export function sentryState(family: Pick<Family, "sentryProject">, integration: Pick<Integration, "status" | "config"> | undefined): SentryState {
  if (!integration || integration.status === "connecting") return "none";
  if (integration.status === "expired") return "expired";
  if (!integration.config.org) return "choose-org";
  return family.sentryProject ? "ready" : "choose-project";
}

/** A sync older than this is redone when the view opens. */
export const SYNC_STALE_MS = 5 * 60 * 1000;

export const syncIsStale = (family: Pick<Family, "ticketsSync">, now = Date.now()) => !family.ticketsSync?.at || now - family.ticketsSync.at > SYNC_STALE_MS;
