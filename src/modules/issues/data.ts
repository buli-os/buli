import { useStore } from "../../store";
import type { Snapshot } from "../../types";
import type { Label, Ticket } from "./types";

export interface IssuesData {
  tickets: Ticket[];
  labels: Label[];
}

const none: IssuesData = { tickets: [], labels: [] };

/** The module's share of the snapshot. */
export const issuesData = (snap: Snapshot): IssuesData => (snap.modules?.issues as IssuesData | undefined) ?? none;

export function useIssuesData(): IssuesData {
  return issuesData(useStore().snap);
}
