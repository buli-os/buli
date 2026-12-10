import { useEffect, useRef } from "react";
import { rpc } from "../api";
import { useStore } from "../store";
import type { Session } from "../types";

/** Confirmation before deleting a session — shared by the session header and the sidebar. */
export function DeleteSessionDialog({ session, onClose, onDeleted }: { session: Session; onClose: () => void; onDeleted?: (id: string) => void }) {
  const { act } = useStore();
  const cancel = useRef<HTMLButtonElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    cancel.current?.focus();
    const key = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  return (
    <div className="confirm" onMouseDown={onClose}>
      <div className="confirm-box" role="alertdialog" aria-label="Delete session" onMouseDown={(e) => e.stopPropagation()}>
        <h3>Delete “{session.title}”?</h3>
        <p>
          The conversation and its artifacts are removed from Buli.
          {session.workspace === "worktree" && (
            <>
              {" "}
              Its worktree folder <code>{session.worktreePath?.split("/").slice(-2).join("/")}</code> is removed too; the branch <code>{session.branch}</code> is kept in git.
            </>
          )}
        </p>
        <div className="confirm-foot">
          <button ref={cancel} className="btn sm" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn sm danger-btn"
            onClick={async () => {
              onClose();
              const ok = await act(rpc("session.delete", { id: session.id, removeWorktree: true }).then(() => true), "Session deleted");
              if (ok) onDeleted?.(session.id);
            }}
          >
            Delete session
          </button>
        </div>
      </div>
    </div>
  );
}
