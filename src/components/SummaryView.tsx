import { CircleCheck, FolderGit2, GitBranch, GitPullRequest } from "lucide-react";
import { useQuery } from "../store";
import type { FileChange, Session, SummaryDoc } from "../types";
import { InlineText } from "./Markdown";
import { ShipCard } from "./ShipCard";

/** A short, readable recap for a human, then the closing actions: ship the branch, close the
 *  session. Nothing here is reviewed. Works without a pull request: files come from git.
 *  `onClose` is set while the session can still be closed. */
export function SummaryView({ ws, onClose, busy }: { ws: Session; onClose?: () => void; busy?: boolean }) {
  const q = useQuery<{ doc: SummaryDoc | null; files: FileChange[] }>("summary.get", { sessionId: ws.id });
  if (!q.data) return <div className="rv-loading">Loading the summary…</div>;
  const { doc, files } = q.data;
  const add = files.reduce((n, f) => n + f.add, 0);
  const del = files.reduce((n, f) => n + f.del, 0);

  return (
    <>
    <article className="summary" aria-label="Summary">
      {doc ? <p className="sm-lead">{doc.outcome}</p> : <p className="sm-lead muted">Claude has not written the summary yet. It is requested when the phase starts.</p>}

      <div className="sm-meta">
        <span>
          <GitPullRequest size={12} /> {ws.pr ? `PR #${ws.pr}` : "No pull request"}
        </span>
        {ws.branch && (
          <span>
            {ws.workspace === "local" ? <GitBranch size={12} /> : <FolderGit2 size={12} />}
            {ws.branch}
          </span>
        )}
        <span>
          {files.length} file{files.length === 1 ? "" : "s"} · <span className="add">+{add}</span> <span className="del">−{del}</span>
        </span>
      </div>

      {doc && (
        <>
          <section>
            <h4>Context</h4>
            <p>{doc.context}</p>
          </section>
          <section>
            <h4>What changed</h4>
            {doc.changes.map((c) => (
              <div key={c.area} className="sm-area">
                <b>{c.area}</b>
                <ul>
                  {c.items.map((x) => (
                    <li key={x}>
                      <InlineText text={x} />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </section>
          <List title="Decisions" items={doc.decisions} />
          <List title="How to check it" items={doc.verify} />
        </>
      )}

      {files.length > 0 && (
        <section>
          <h4>Files touched</h4>
          <div className="sm-files">
            {files.map((f) => (
              <div key={f.path} className="sm-file">
                <span className="p">{f.path}</span>
                <span className="add">{f.add ? `+${f.add}` : ""}</span>
                <span className="del">{f.del ? `−${f.del}` : ""}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {doc && <List title="Follow-ups" items={doc.followUps} />}
    </article>

    <div className="sm-wrap" aria-label="Wrap up">
      <ShipCard ws={ws} outcome={doc?.outcome} />
      {ws.status === "done" ? (
        <div className="sm-close done">
          <CircleCheck size={14} />
          <span>This session is closed. Sending a message reopens it.</span>
        </div>
      ) : (
        onClose && (
          <div className="sm-close">
            <span>
              <b>Close the session</b>
              Commits the summary with the other intent files and stops Claude. The branch stays as it is.
            </span>
            <button className="btn sm primary" onClick={onClose} disabled={busy} title={busy ? "Claude is still working" : undefined}>
              Close session
            </button>
          </div>
        )
      )}
    </div>
    </>
  );
}

function List({ title, items }: { title: string; items: string[] }) {
  if (!items?.length) return null;
  return (
    <section>
      <h4>{title}</h4>
      <ul>
        {items.map((x) => (
          <li key={x}>
            <InlineText text={x} />
          </li>
        ))}
      </ul>
    </section>
  );
}
