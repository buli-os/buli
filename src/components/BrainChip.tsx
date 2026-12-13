import clsx from "clsx";
import { Brain, PencilLine, Plus, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { rpc } from "../api";
import { openBrain, type BrainDiff } from "../brain";
import { useStore } from "../store";
import type { JournalItem } from "../types";
import { DiffLines } from "./DiffLines";

/**
 * The line at the end of a conversation when the brain changed after it. Hovering shows the
 * change, with Revert, Edit (opens the file in Settings) and Complete (tell Claude what to add).
 */
export function BrainChip({ it }: { it: JournalItem }) {
  const p = it.payload as { updateId: string; projectId: string; summary: string; files?: { path: string; add: number; del: number }[]; status?: string; source?: string };
  const { act } = useStore();
  const [open, setOpen] = useState(false);
  // Pinned by a click, or while typing a completion: leaving the chip no longer closes it.
  const [pinned, setPinned] = useState(false);
  const [diff, setDiff] = useState<BrainDiff>();
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  // Above the chip, unless it sits too close to the top of the window.
  const [below, setBelow] = useState(false);
  const timer = useRef<number>(undefined);
  const box = useRef<HTMLDivElement>(null);
  const status = p.status ?? "applied";
  const files = p.files ?? [];

  useEffect(() => {
    if (!open || diff) return;
    rpc<BrainDiff>("brain.diff", { id: p.updateId }).then(setDiff, () => {});
  }, [open, diff, p.updateId]);
  // Once pinned, a click elsewhere or esc closes it.
  useEffect(() => {
    if (!pinned) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && close();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", esc);
    };
  }, [pinned]);

  const close = () => {
    setOpen(false);
    setPinned(false);
    setAdding(false);
  };
  const show = () => {
    setBelow((box.current?.getBoundingClientRect().top ?? 1000) < 420);
    setOpen(true);
  };
  const enter = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(show, 180);
  };
  const leave = () => {
    window.clearTimeout(timer.current);
    if (!pinned) timer.current = window.setTimeout(() => setOpen(false), 220);
  };

  const label = status === "reverted" ? "Brain change reverted" : status === "amended" ? "Brain updated · edited" : p.source === "complete" ? "Brain completed" : "Brain updated";
  const count = files.length === 1 ? files[0].path : `${files.length} files`;

  const send = async () => {
    const t = text.trim();
    if (!t) return;
    const ok = await act(rpc("brain.complete", { id: p.updateId, text: t }).then(() => true), "Claude is adding it to the brain…");
    if (ok) {
      setText("");
      close();
    }
  };

  return (
    <div className="brain-row" data-seq={it.seq} ref={box} onMouseEnter={enter} onMouseLeave={leave}>
      <button
        className={clsx("brain-chip", status)}
        aria-expanded={open}
        aria-label={`${label}: ${p.summary}`}
        onClick={() => {
          show();
          setPinned(true);
        }}
      >
        <Brain size={13} strokeWidth={1.75} />
        <span className="t">{label}</span>
        {files.length > 0 && <span className="f">· {count}</span>}
      </button>
      {open && (
        <div className={clsx("brain-pop", below && "below")} role="dialog" aria-label="Brain change">
          <div className="bp-head">
            <Brain size={14} strokeWidth={1.75} />
            <span className={clsx("bp-sum", status === "reverted" && "struck")}>{p.summary}</span>
          </div>
          <div className="bp-diff">
            {!diff ? (
              <div className="bp-loading">Loading the change…</div>
            ) : (
              diff.files.map((f) => (
                <div key={f.path} className="bp-file">
                  <button className="bp-path" title="Open in Settings" onClick={() => openBrain({ projectId: p.projectId, path: f.path, updateId: p.updateId })}>
                    {f.path}
                  </button>
                  <div className="diff-lines">
                    <DiffLines lines={f.lines.filter((l) => l.k !== "h")} />
                  </div>
                </div>
              ))
            )}
          </div>
          {adding ? (
            <div className="bp-add">
              <textarea
                autoFocus
                rows={3}
                value={text}
                placeholder="What should the brain also know, or say differently?"
                onFocus={() => setPinned(true)}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send();
                }}
              />
              <div className="bp-actions">
                <button className="btn sm" onClick={() => setAdding(false)}>
                  Cancel
                </button>
                <button className="btn sm primary" disabled={!text.trim()} onClick={send}>
                  Add to brain <kbd>⌘↵</kbd>
                </button>
              </div>
            </div>
          ) : (
            <div className="bp-actions">
              {status !== "reverted" && (
                <button className="btn sm" onClick={() => act(rpc("brain.revert", { id: p.updateId }), "Brain change reverted")}>
                  <Undo2 size={12} /> Revert
                </button>
              )}
              <button className="btn sm" onClick={() => openBrain({ projectId: p.projectId, path: files[0]?.path, updateId: p.updateId })}>
                <PencilLine size={12} /> Edit
              </button>
              <button
                className="btn sm"
                onClick={() => {
                  setAdding(true);
                  setPinned(true);
                }}
              >
                <Plus size={12} /> Complete
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
