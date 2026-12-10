import { useMemo } from "react";
import type { Session } from "../../types";
import type { ModuleCtx } from "../types";
import { useIssuesData } from "./data";
import { StatusDot } from "./Issues";
import { ticketKey } from "./tickets";

/** In a session's details: the issues it was started from, each a link to it. */
export function SessionIssues({ session, ctx, onLeave }: { session: Session; ctx: ModuleCtx; onLeave?: () => void }) {
  const { tickets } = useIssuesData();
  const mine = useMemo(() => tickets.filter((t) => t.sessionIds.includes(session.id)), [tickets, session.id]);
  if (!mine.length) return null;
  return (
    <>
      <div className="menu-sep" />
      <div className="menu-label">Started from</div>
      {mine.map((t) => (
        <button
          key={t.id}
          className="sd-row sd-btn issue-link"
          onClick={() => {
            onLeave?.();
            ctx.open("issues", { spaceId: t.spaceId, state: { issueId: t.id } });
          }}
          title={t.title}
          aria-label={`Open issue ${ticketKey(t)}`}
        >
          <StatusDot status={t.status} />
          <span className="mono">{ticketKey(t)}</span>
          <span className="sd-ellipsis muted">{t.title}</span>
        </button>
      ))}
    </>
  );
}
