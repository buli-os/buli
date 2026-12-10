import { CircleDot } from "lucide-react";
import type { BuliModule, ScreenProps } from "../types";
import { issuesData } from "./data";
import { Issues } from "./Issues";
import { SessionIssues } from "./SessionIssues";
import "./styles.css";

function Screen({ ctx, project, space, state, setState }: ScreenProps) {
  return (
    <Issues
      project={project}
      family={space}
      selectedId={typeof state.issueId === "string" ? state.issueId : undefined}
      onSelect={(id) => setState({ issueId: id })}
      onOpenSession={ctx.openSession}
      onStart={(s) => ctx.startSession({ title: s.title, firstMessage: s.firstMessage, params: { ticketId: s.ticketId }, editMessage: true })}
      onSettings={() => ctx.openSettings("projects")}
    />
  );
}

export const issues: BuliModule = {
  id: "issues",
  name: "Issues & feedback",
  description: "The tickets of a space, your own and those synced from Sentry. Start a session from an issue.",
  offNote: "Tickets, labels and their links to sessions are kept.",
  icon: CircleDot,
  Screen,
  nav: { label: "Issues & feedback", slot: "top", hint: "⇧⌘I", badge: (snap, space) => issuesData(snap).tickets.filter((t) => t.spaceId === space.id && t.status === "todo").length },
  commands: [{ id: "issues", label: "Go to Issues & feedback", icon: CircleDot, hint: "⇧⌘I", run: (ctx) => ctx.open("issues") }],
  shortcuts: [{ key: "i", shift: true, run: (ctx) => ctx.open("issues") }],
  SessionDetails: SessionIssues,
};
