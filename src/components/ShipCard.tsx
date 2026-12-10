import clsx from "clsx";
import { ArrowUpRight, Check } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { rpc } from "../api";
import { commitMessage, shipSteps, type ShipAction, type ShipStep } from "../ship";
import { useQuery, useStore } from "../store";
import type { Session, ShipStatus } from "../types";

const rpcFor: Record<ShipAction, string> = {
  commit: "git.commit",
  push: "git.push",
  pr: "pr.create",
  merge: "pr.merge",
  mergeLocal: "git.mergeLocal",
  cleanup: "session.cleanup",
};
const done: Record<ShipAction, string> = {
  commit: "Committed",
  push: "Pushed",
  pr: "Pull request opened",
  merge: "Merged",
  mergeLocal: "Merged locally",
  cleanup: "Worktree removed",
};

/** Branch state and the shipping actions. Summary's card and the right panel share it. */
export function useShip(ws: Session) {
  const { toast } = useStore();
  const q = useQuery<ShipStatus>(ws.workspace ? "ship.status" : null, { sessionId: ws.id }, { live: false });
  const [working, setWorking] = useState<ShipAction | "">("");
  const [error, setError] = useState<{ key: ShipAction; text: string } | null>(null);
  const checksRunning = q.data?.pr?.checks?.some((c) => c.status === "running");

  // Checks change on GitHub's side: poll while they run, slowly otherwise. Turns change files: refresh when one ends.
  useEffect(() => {
    if (!ws.workspace) return;
    const id = window.setInterval(q.reload, checksRunning ? 15_000 : 60_000);
    return () => clearInterval(id);
  }, [checksRunning, q.reload, ws.workspace]);
  useEffect(() => {
    if (ws.status !== "running") q.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.status, ws.pr, ws.branch, ws.mergedAt, ws.worktreeRemovedAt]);

  const run = useCallback(
    async (key: ShipAction, extra: Record<string, unknown> = {}) => {
      setWorking(key);
      setError(null);
      try {
        await rpc(rpcFor[key], { sessionId: ws.id, ...extra });
        toast(done[key]);
        return true;
      } catch (e) {
        setError({ key, text: (e as Error).message });
        return false;
      } finally {
        setWorking("");
        q.reload();
      }
    },
    [ws.id, toast, q.reload],
  );

  return { status: q.data, loadError: q.error, reload: q.reload, run, working, error };
}

/** “Ship this branch”: commit → push → pull request → merge → clean up, the next step highlighted. */
export function ShipCard({ ws, outcome }: { ws: Session; outcome?: string | null }) {
  const ship = useShip(ws);
  const [confirm, setConfirm] = useState<ShipAction | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const st = ship.status;

  if (!ws.workspace) return null;
  if (!st && ship.loadError) {
    return (
      <section className="ship" aria-label="Ship this branch">
        <div className="ship-head">
          <b>Ship this branch</b>
          <span className="spacer" />
          <button className="btn sm" onClick={ship.reload}>
            Retry
          </button>
        </div>
        <div className="ship-err pad">
          Could not read the branch: {ship.loadError}
          {/Unknown method/.test(ship.loadError) && " — the Buli daemon is older than the app. Restart Buli."}
        </div>
      </section>
    );
  }
  if (!st) return <div className="ship skeleton" aria-label="Ship this branch" />;

  if (st.worktreeRemoved) {
    return (
      <section className="ship" aria-label="Ship this branch">
        <ShipHead st={st} />
        <div className="ship-note">
          <Check size={13} className="ok" />
          {ws.mergedAt ? `Merged into ${st.base ?? "the base branch"}${ws.pr ? ` as #${ws.pr}` : ""}. ` : ""}Worktree removed — this session is read-only.
        </div>
      </section>
    );
  }

  const { steps, note } = shipSteps(st);
  const click = async (s: ShipStep) => {
    if (s.key === "commit") return setMessage(commitMessage(ws.provisional ? "" : ws.title, outcome));
    if (s.confirm && confirm !== s.key) return setConfirm(s.key);
    setConfirm(null);
    await ship.run(s.key);
  };
  const commit = async () => {
    if (!message?.trim()) return;
    if (await ship.run("commit", { message })) setMessage(null);
  };

  return (
    <section className="ship" aria-label="Ship this branch">
      <ShipHead st={st} />
      {steps.map((s) => (
        <div key={s.key} className={clsx("ship-row", s.state)} data-step={s.key}>
          <span className={clsx("ship-st", s.state, s.primary && "next")}>{s.state === "done" && <Check size={9} strokeWidth={3} />}</span>
          <span className="ship-name">{s.label}</span>
          <span className="ship-detail">
            {s.detail}
            {s.link && (
              <button className="ship-link" title="Open on GitHub" aria-label="Open on GitHub" onClick={() => rpc("files.open", { target: s.link }).catch(() => {})}>
                <ArrowUpRight size={12} />
              </button>
            )}
          </span>
          {s.action && !(s.key === "commit" && message !== null) ? (
            <button
              className={clsx("btn sm", confirm === s.key ? "danger-btn" : s.primary && "primary")}
              disabled={!s.enabled || !!ship.working}
              title={s.reason}
              onClick={() => click(s)}
              onBlur={() => confirm === s.key && setConfirm(null)}
            >
              {ship.working === s.key ? "Working…" : confirm === s.key ? `Confirm ${s.action.toLowerCase()}` : s.action}
            </button>
          ) : (
            <span />
          )}
          {s.key === "commit" && message !== null && (
            <div className="ship-commit">
              <textarea
                autoFocus
                rows={Math.min(4, message.split("\n").length)}
                value={message}
                aria-label="Commit message"
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && e.metaKey && !e.ctrlKey) commit();
                  if (e.key === "Escape") setMessage(null);
                }}
              />
              <button className="btn sm" onClick={() => setMessage(null)}>
                Cancel
              </button>
              <button className="btn sm primary" disabled={!message.trim() || ship.working === "commit"} onClick={commit}>
                {ship.working === "commit" ? "Committing…" : `Commit ${st.dirty} file${st.dirty === 1 ? "" : "s"}`}
              </button>
            </div>
          )}
          {s.warn && <div className="ship-err">{s.warn}</div>}
          {ship.error?.key === s.key && <div className="ship-err">{ship.error.text}</div>}
        </div>
      ))}
      {note && <div className="ship-note">{note}</div>}
    </section>
  );
}

function ShipHead({ st }: { st: ShipStatus }) {
  return (
    <div className="ship-head">
      <b>Ship this branch</b>
      <span className="mono">{st.workspace === "worktree" && st.base ? `${st.branch} → ${st.base}` : st.branch}</span>
      <span className="spacer" />
      <span>{st.workspace === "local" ? "Working copy" : st.hasRemote ? "origin" : "No remote"}</span>
    </div>
  );
}
