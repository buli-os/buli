export type TicketStatus = "todo" | "doing" | "done";

/** An entry of Issues & feedback. Status and labels live in Buli only. */
export interface Ticket {
  id: string;
  spaceId: string;
  source: "sentry" | "manual";
  /** Sentry: the issue's short id, e.g. `WEB-1Z4`. */
  externalId: string | null;
  /** Manual: number within the space. */
  n: number | null;
  title: string;
  url: string | null;
  status: TicketStatus;
  /** 1 once the user set the status; until then a Sentry ticket follows Sentry. */
  statusByUser: number;
  /** What the source says, e.g. `unresolved` / `resolved`. */
  sourceStatus: string | null;
  meta: { substatus?: string | null; category?: string | null; occurrences?: number | null; users?: number | null; firstSeen?: string | null; lastSeen?: string | null; culprit?: string | null } | null;
  labelIds: string[];
  sessionIds: string[];
  createdAt: number;
  updatedAt: number;
}

/** Shared by all the spaces of a project. */
export interface Label {
  id: string;
  projectId: string;
  name: string;
  color: string;
}
