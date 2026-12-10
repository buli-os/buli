import { Archive, ArchiveRestore, ChevronLeft, ChevronRight, CircleCheck, FolderInput, Pencil, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { stageLabel, type Family, type Section } from "../types";
import { familyIcons } from "./Avatar";

/** A space a session can go to, with the sections it can land in. */
export interface Destination {
  family: Family;
  sections: Section[];
}

export interface SessionMenuAt {
  x: number;
  y: number;
}

/** Right-click menu on a session row: Rename, Move to, Close, Archive or Restore, Delete. */
export function SessionContextMenu({
  at,
  archived,
  onRename,
  onArchive,
  onRestore,
  onDelete,
  onClose,
  destinations = [],
  currentSectionId,
  onMove,
  onCloseSession,
}: {
  /** Set when the session can be closed from here: no phases, not done yet. */
  onCloseSession?: () => void;
  destinations?: Destination[];
  currentSectionId?: string;
  onMove?: (to: { sectionId: string; label: string }) => void;
  at: SessionMenuAt;
  archived: boolean;
  onRename: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(at);
  // "Move to…" swaps the menu's items for the list of places.
  const [moving, setMoving] = useState(false);
  const places = destinations.map((d) => ({ ...d, sections: d.sections.filter((s) => s.id !== currentSectionId) })).filter((d) => d.sections.length > 0);

  // Keep the menu inside the window, then focus its first item.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ x: Math.max(4, Math.min(at.x, window.innerWidth - r.width - 4)), y: Math.max(4, Math.min(at.y, window.innerHeight - r.height - 4)) });
    el.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [at, moving]);

  useEffect(() => {
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    // Scrolling anywhere (the sidebar list in particular) detaches the menu from its row.
    window.addEventListener("scroll", onClose, true);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);

  const move = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const run = (f: () => void) => () => {
    onClose();
    f();
  };

  if (moving) {
    // Each space is a group; its open sections (releases in a development space) are the choices.
    return (
      <div ref={ref} className="menu ctx-menu" role="menu" aria-label="Move session to" style={{ left: pos.x, top: pos.y }} onKeyDown={move} onContextMenu={(e) => e.preventDefault()}>
        <button className="menu-item" role="menuitem" onClick={() => setMoving(false)} onKeyDown={(e) => e.key === "ArrowLeft" && setMoving(false)}>
          <ChevronLeft size={13} /> Move to
        </button>
        {places.map((d) => {
          const Icon = familyIcons[d.family.icon];
          return (
            <div key={d.family.id} role="group" aria-label={d.family.name}>
              <div className="menu-sep" />
              <div className="menu-label">
                <Icon size={12} style={{ verticalAlign: -2, marginRight: 5 }} />
                {d.family.name}
              </div>
              {d.sections.map((s) => (
                <button key={s.id} className="menu-item" role="menuitem" onClick={run(() => onMove?.({ sectionId: s.id, label: `${d.family.name} · ${s.title}` }))}>
                  <span style={{ width: 13 }} /> {s.title}
                  {s.stage && <span className="r">{stageLabel[s.stage]}</span>}
                </button>
              ))}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div ref={ref} className="menu ctx-menu" role="menu" aria-label="Session actions" style={{ left: pos.x, top: pos.y }} onKeyDown={move} onContextMenu={(e) => e.preventDefault()}>
      <button className="menu-item" role="menuitem" onClick={run(onRename)}>
        <Pencil size={13} /> Rename
      </button>
      {onMove && places.length > 0 && (
        <button className="menu-item" role="menuitem" aria-haspopup="menu" onClick={() => setMoving(true)} onKeyDown={(e) => e.key === "ArrowRight" && setMoving(true)}>
          <FolderInput size={13} /> Move to…
          <ChevronRight size={13} className="r" />
        </button>
      )}
      {onCloseSession && (
        <button className="menu-item" role="menuitem" onClick={run(onCloseSession)}>
          <CircleCheck size={13} /> Close
        </button>
      )}
      {archived ? (
        <button className="menu-item" role="menuitem" onClick={run(onRestore)}>
          <ArchiveRestore size={13} /> Restore
        </button>
      ) : (
        <button className="menu-item" role="menuitem" onClick={run(onArchive)}>
          <Archive size={13} /> Archive
        </button>
      )}
      <div className="menu-sep" />
      <button className="menu-item danger" role="menuitem" onClick={run(onDelete)}>
        <Trash2 size={13} /> Delete session…
      </button>
    </div>
  );
}
