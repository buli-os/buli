import clsx from "clsx";
import { AlertTriangle, Check, Info } from "lucide-react";
import { useState } from "react";

export interface DeletePlan {
  branch: { name: string; current: boolean; onlyHere: number; mergedInto: string | null; upstream: string | null } | null;
  worktree: { path: string; name: string; branch?: string; main: boolean; dirty: number; files: string[]; sessionId: string | null; sessionTitle: string | null; running: boolean } | null;
  risky: boolean;
}
export interface DeleteChoice {
  branch?: string;
  worktree?: string;
  remote: boolean;
  force: boolean;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * Delete a branch, its worktree, or both. What would be lost (uncommitted files, commits no
 * other branch or remote holds) is listed up front, and then confirmed a second time.
 */
export function DeleteDialog({ plan, from, onDone }: { plan: DeletePlan; from: "branch" | "worktree"; onDone: (c: DeleteChoice | null) => void }) {
  const b = plan.branch;
  const w = plan.worktree;
  // git cannot delete a branch checked out in a worktree: deleting the branch takes the worktree with it.
  const [delBranch, setDelBranch] = useState(from === "branch" && !!b);
  const [delWt, setDelWt] = useState(!!w);
  const [remote, setRemote] = useState(false);
  const [step, setStep] = useState<1 | 2>(1);
  const wtLocked = delBranch && !!w;
  const wtOn = !!w && (delWt || wtLocked);

  const lostFiles = wtOn ? w!.dirty : 0;
  const lostCommits = delBranch && b && !b.mergedInto ? (remote && b.upstream ? Math.max(b.onlyHere, 1) : b.onlyHere) : 0;
  const risky = lostFiles > 0 || lostCommits > 0;
  const blocked = (wtOn && w!.running) || (delBranch && b?.current) || (wtOn && w!.main) ? true : false;
  const nothing = !delBranch && !wtOn;

  const names = [delBranch && b ? `branch ${b.name}` : null, wtOn ? `worktree ${w!.name}` : null].filter(Boolean).join(" and ");
  const title = step === 2 ? "Delete for good?" : from === "branch" ? `Delete branch ${b?.name}` : `Delete worktree ${w?.name}`;
  const submit = () => {
    if (risky && step === 1) return setStep(2);
    onDone({ branch: delBranch ? b?.name : undefined, worktree: wtOn ? w!.path : undefined, remote: delBranch && remote, force: risky });
  };

  return (
    <div className="confirm" onMouseDown={() => onDone(null)}>
      <div className="confirm-box gd" role="alertdialog" aria-label={title} onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === "Escape" && onDone(null)}>
        <h3>{title}</h3>
        {step === 1 ? (
          <>
            <div className="gd-opts">
              {b && (
                <label className="gt-check-l">
                  <input type="checkbox" checked={delBranch} onChange={(e) => setDelBranch(e.target.checked)} disabled={b.current} /> Delete branch <code>{b.name}</code>
                </label>
              )}
              {w && (
                <label className="gt-check-l" title={wtLocked ? "A branch checked out in a worktree can only be deleted with it." : undefined}>
                  <input type="checkbox" checked={wtOn} onChange={(e) => setDelWt(e.target.checked)} disabled={wtLocked || w.main} /> {from === "branch" ? "Also delete" : "Delete"} worktree <code>{w.name}</code>
                </label>
              )}
              {b?.upstream && (
                <label className={clsx("gt-check-l", !delBranch && "dim")}>
                  <input type="checkbox" checked={remote && delBranch} onChange={(e) => setRemote(e.target.checked)} disabled={!delBranch} /> Also delete the remote branch <code>{b.upstream}</code>
                </label>
              )}
            </div>
            <ul className="gd-facts" aria-label="What this deletes">
              {wtOn && w!.running && (
                <li className="bad">
                  <AlertTriangle size={13} /> Claude is working in this worktree. Stop the session first.
                </li>
              )}
              {delBranch && b?.current && (
                <li className="bad">
                  <AlertTriangle size={13} /> {b.name} is checked out in the main checkout. Check out another branch first.
                </li>
              )}
              {wtOn &&
                (w!.dirty > 0 ? (
                  <li className="warn">
                    <AlertTriangle size={13} />
                    <span>
                      {plural(w!.dirty, "uncommitted file")} in {w!.name} will be lost.
                      <span className="gd-files mono">
                        {w!.files.join("\n")}
                        {w!.dirty > w!.files.length ? `\n… and ${w!.dirty - w!.files.length} more` : ""}
                      </span>
                    </span>
                  </li>
                ) : (
                  <li className="ok">
                    <Check size={13} /> No uncommitted changes in {w!.name}.
                  </li>
                ))}
              {delBranch &&
                b &&
                (b.mergedInto ? (
                  <li className="ok">
                    <Check size={13} /> Merged into {b.mergedInto}.
                  </li>
                ) : b.onlyHere > 0 ? (
                  <li className="warn">
                    <AlertTriangle size={13} /> Not merged: {plural(b.onlyHere, "commit")} {b.onlyHere === 1 ? "exists" : "exist"} only on this branch and will be lost.
                  </li>
                ) : remote && b.upstream ? (
                  <li className="warn">
                    <AlertTriangle size={13} /> Not merged, and {b.upstream} is the only other place that holds its commits.
                  </li>
                ) : (
                  <li className="info">
                    <Info size={13} /> Not merged, but its commits are kept on {b.upstream ?? "another branch"}.
                  </li>
                ))}
              {wtOn && w!.sessionId && !w!.running && (
                <li className="info">
                  <Info size={13} /> The session “{w!.sessionTitle}” works here: it is closed and becomes read-only.
                </li>
              )}
              {!delBranch && w?.branch && wtOn && (
                <li className="info">
                  <Info size={13} /> The branch {w.branch} is kept.
                </li>
              )}
            </ul>
          </>
        ) : (
          <p>
            This deletes the {names}. Lost for good:{" "}
            {[lostFiles > 0 ? plural(lostFiles, "uncommitted file") : null, lostCommits > 0 ? (b?.onlyHere ? `${plural(b.onlyHere, "commit")} found on no other branch` : "the commits only its remote branch holds") : null].filter(Boolean).join(" and ")}.
          </p>
        )}
        <div className="confirm-foot">
          {step === 2 && (
            <button className="btn sm" onClick={() => setStep(1)}>
              Back
            </button>
          )}
          <span className="spacer" />
          <button className="btn sm" onClick={() => onDone(null)}>
            Cancel
          </button>
          <button autoFocus className="btn sm danger-btn" disabled={blocked || nothing} onClick={submit}>
            {step === 2 ? "Delete anyway" : "Delete"}
          </button>
        </div>
      </div>
    </div>
  );
}
