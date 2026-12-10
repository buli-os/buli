import clsx from "clsx";
import { ArrowLeft, ArrowUpRight, CircleCheck, CircleX, LoaderCircle, LocateFixed } from "lucide-react";
import { useEffect, useState } from "react";
import { rpc } from "../api";
import { DiffLines } from "./DiffLines";
import { useQuery, useStore } from "../store";
import type { BranchCommit, DiffLine, FileChange, Session } from "../types";
import { ago } from "../lib";
import { useShip } from "./ShipCard";
import { useCapability } from "../modules/host";

type Tab = "changes" | "checks";

/** The Changes tab of a Development session's side panel: pull request, changed files and diffs, checks. */
export function ChangesView({ ws, onLocate }: { ws: Session; /** Shows a file in the editor; absent when there is none. */ onLocate?: (path: string) => void }) {
  const { act, toast } = useStore();
  const [tab, setTab] = useState<Tab>("changes");
  const [selected, setSelected] = useState<FileChange | null>(null);
  const [confirmMerge, setConfirmMerge] = useState(false);
  // Only what is not committed yet; once it is, the branch's commits are listed instead.
  const changesQ = useQuery<FileChange[]>("git.changes", { sessionId: ws.id, uncommitted: true });
  const commitsQ = useQuery<BranchCommit[]>(ws.workspace === "worktree" ? "git.sessionCommits" : null, { sessionId: ws.id });
  const commits = commitsQ.data ?? [];
  // Same state and actions as Summary's “Ship this branch” card.
  const ship = useShip(ws);
  const changes = changesQ.data ?? [];
  const pr = ship.status?.pr ?? null;
  const hasRemote = ship.status?.hasRemote;
  const checks = pr?.checks ?? [];
  const ciRunning = checks.some((c) => c.status === "running");
  const ciFailed = checks.some((c) => c.status === "fail");
  const merged = pr?.state === "MERGED";
  const totals = changes.reduce((a, f) => ({ add: a.add + f.add, del: a.del + f.del }), { add: 0, del: 0 });
  const working = ship.working === "pr" ? "pr" : ship.working === "merge" ? "merge" : "";
  const review = useCapability("changes.review");
  const canReview = !!review && changes.length > 0 && !ws.worktreeRemovedAt;
  const checkout = ws.workspace === "worktree" ? ws.id : "main";
  const reviewBtn = canReview && (
    <button className="btn sm" onClick={() => review({ checkout })} title="Open this checkout's local changes in Git Tree, to stage and commit">
      Review & commit
    </button>
  );

  useEffect(() => {
    if (selected && !changes.some((c) => c.path === selected.path)) setSelected(null);
  }, [changes, selected]);
  useEffect(() => {
    if (ship.error && (ship.error.key === "pr" || ship.error.key === "merge")) toast(ship.error.text);
  }, [ship.error, toast]);

  const createPr = () => ship.run("pr");
  const merge = async () => {
    setConfirmMerge(false);
    await ship.run("merge");
  };

  return (
    <div className="side-changes">
      <div className="pr-bar">
        {pr ? (
          <>
            <span className="pr-id">
              Pull request <span className="n">#{pr.number}</span>
            </span>
            <span className={clsx("pr-state", merged ? "merged" : ciRunning ? "pending" : ciFailed && "failed")}>
              <span className="d" />
              {merged ? "Merged" : pr.state === "CLOSED" ? "Closed" : ciRunning ? "Checks running" : ciFailed ? "Checks failing" : pr.draft ? "Draft" : "Ready"}
            </span>
            <span className="spacer" />
            {reviewBtn}
            <button className="icon-btn" title="Open on GitHub" aria-label="Open on GitHub" onClick={() => act(rpc("files.open", { target: pr.url }))}>
              <ArrowUpRight size={15} strokeWidth={1.75} />
            </button>
            {!merged && pr.state === "OPEN" && (
              <button className={clsx("btn sm", confirmMerge ? "danger-btn" : "primary")} disabled={working === "merge"} onClick={() => (confirmMerge ? merge() : setConfirmMerge(true))} onBlur={() => setConfirmMerge(false)}>
                {working === "merge" ? "Merging…" : confirmMerge ? "Confirm merge" : "Merge"}
              </button>
            )}
          </>
        ) : (
          <>
            <span className="pr-id" style={{ color: "var(--fg-3)", fontWeight: 400 }}>
              {ws.workspace === "local" ? "Current branch · no pull request" : hasRemote === false ? "No remote · no pull request" : "No pull request"}
            </span>
            <span className="spacer" />
            {reviewBtn}
            {ws.workspace === "worktree" && (
              <button className="btn sm" onClick={createPr} disabled={working === "pr" || (changes.length === 0 && commits.length === 0) || hasRemote === false || !!ws.worktreeRemovedAt} title={hasRemote === false ? "This repository has no origin remote" : changes.length === 0 && commits.length === 0 ? "Nothing to open a PR for yet" : "Push the branch and open a pull request"}>
                {working === "pr" ? "Opening…" : "Create PR"}
              </button>
            )}
          </>
        )}
      </div>

      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === "changes"} className={clsx("tab", tab === "changes" && "active")} onClick={() => setTab("changes")}>
          {changes.length === 0 && commits.length > 0 ? (
            <>
              Commits <span className="c">{commits.length}</span>
            </>
          ) : (
            <>
              Changes <span className="c">{changes.length}</span>
            </>
          )}
        </button>
        <button role="tab" aria-selected={tab === "checks"} className={clsx("tab", tab === "checks" && "active")} onClick={() => setTab("checks")}>
          Checks {checks.length > 0 && <span className="c">{checks.filter((c) => c.status === "pass").length}/{checks.length}</span>}
        </button>
        <span className="spacer" />
        {tab === "changes" && changes.length > 0 && (
          <span className="mono-s">
            <span className="add">+{totals.add}</span> <span className="del">−{totals.del}</span>
          </span>
        )}
      </div>

      <div className="plist">
        {tab === "changes" &&
          (selected ? (
            <DiffView sessionId={ws.id} f={selected} onBack={() => setSelected(null)} onLocate={onLocate && (() => onLocate(selected.path))} />
          ) : changes.length ? (
            changes.map((f) => <FileRow key={f.path} f={f} onClick={() => setSelected(f)} onLocate={onLocate && (() => onLocate(f.path))} />)
          ) : commits.length ? (
            <>
              <div className="commits-note">Nothing left to commit. Commits on this branch:</div>
              {commits.map((c) => (
                <button
                  key={c.sha}
                  className="frow commit-row"
                  onClick={() => review?.({ checkout, sha: c.sha })}
                  disabled={!review}
                  title={review ? `Show ${c.short} in Git Tree` : c.subject}
                  data-sha={c.short}
                >
                  <span className="mono-s sha">{c.short}</span>
                  <span className="fname">{c.subject}</span>
                  <span className="stats">{ago(c.at * 1000)}</span>
                </button>
              ))}
            </>
          ) : (
            <div className="panel-empty">
              <b>No changes yet</b>
              {changesQ.error ?? `Files Claude edits ${ws.workspace === "worktree" ? "on this branch" : "in your working copy"} show up here.`}
            </div>
          ))}
        {tab === "checks" &&
          (checks.length ? (
            checks.map((c) => (
              <button key={c.name} className="check" onClick={() => c.url && act(rpc("files.open", { target: c.url }))} disabled={!c.url}>
                {c.status === "pass" ? <CircleCheck size={14} strokeWidth={1.75} style={{ color: "var(--green)" }} /> : c.status === "fail" ? <CircleX size={14} strokeWidth={1.75} style={{ color: "var(--red)" }} /> : <LoaderCircle size={14} strokeWidth={1.75} className="spin" style={{ color: "var(--amber)" }} />}
                {c.name}
                <span className="t">{c.status === "pass" ? "passed" : c.status === "fail" ? "failed" : "running"}</span>
              </button>
            ))
          ) : (
            <div className="panel-empty">
              <b>No checks</b>
              {pr ? "This pull request has no CI checks." : "Checks appear once a pull request is open."}
            </div>
          ))}
      </div>
    </div>
  );
}

function splitPath(p: string) {
  const i = p.lastIndexOf("/");
  return { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
}

function FileRow({ f, onClick, onLocate }: { f: FileChange; onClick: () => void; onLocate?: () => void }) {
  const { dir, name } = splitPath(f.path);
  return (
    <div className="frow" role="button" tabIndex={0} onClick={onClick} onKeyDown={(e) => e.key === "Enter" && onClick()} title={f.path} data-path={f.path}>
      <span className={clsx("kind", f.kind)} />
      <span className="fname">{name}</span>
      <span className="fdir">
        <bdi>{dir}</bdi>
      </span>
      <span className="stats">
        {f.add > 0 && <span className="add">+{f.add}</span>}
        {f.del > 0 && <span className="del">−{f.del}</span>}
      </span>
      {onLocate && (
        <button
          className="frow-locate"
          title="Open in IDE"
          aria-label={`Open ${name} in IDE`}
          onClick={(e) => {
            e.stopPropagation();
            onLocate();
          }}
        >
          <LocateFixed size={13} strokeWidth={1.75} />
        </button>
      )}
    </div>
  );
}

function DiffView({ sessionId, f, onBack, onLocate }: { sessionId: string; f: FileChange; onBack: () => void; onLocate?: () => void }) {
  const { name } = splitPath(f.path);
  const q = useQuery<DiffLine[]>("git.diff", { sessionId, path: f.path });
  return (
    <div className="diff">
      <div className="diff-head">
        <button className="icon-btn sm" onClick={onBack} aria-label="Back to changed files">
          <ArrowLeft size={13} />
        </button>
        <span style={{ fontWeight: 500 }}>{name}</span>
        <span className="spacer" />
        <span className="mono-s">
          <span className="add">+{f.add}</span> <span className="del">−{f.del}</span>
        </span>
        {onLocate && (
          <button className="icon-btn sm" onClick={onLocate} title="Open in IDE" aria-label="Open in IDE">
            <LocateFixed size={13} strokeWidth={1.75} />
          </button>
        )}
      </div>
      {q.data?.length === 0 && <div className="panel-empty">No textual diff (binary file, or only its mode changed).</div>}
      <DiffLines lines={q.data ?? []} />
    </div>
  );
}
