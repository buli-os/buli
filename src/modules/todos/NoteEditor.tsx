import { Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../../api";
import { ago } from "../../lib";
import { useStore } from "../../store";
import { isEmptyNote, noteName } from "./model";
import type { Note } from "./types";

/** How long after the last keystroke a note is saved. */
const SAVE_AFTER_MS = 500;

/** A note, open: its title and its Markdown text, saved as they are typed. Closed while empty, it is deleted. */
export function NoteEditor({ note, onClose }: { note: Note; onClose: () => void }) {
  const { act } = useStore();
  // What is typed lives here: a snapshot coming in while typing never replaces it.
  const [title, setTitle] = useState(note.title);
  const [body, setBody] = useState(note.body);
  const [confirming, setConfirming] = useState(false);
  const latest = useRef({ title, body });
  latest.current = { title, body };
  const dirty = useRef(false);
  const deleted = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const save = useCallback(() => {
    clearTimeout(timer.current);
    if (!dirty.current || deleted.current) return;
    dirty.current = false;
    act(rpc("note.update", { id: note.id, ...latest.current }));
  }, [act, note.id]);

  const changed = () => {
    dirty.current = true;
    clearTimeout(timer.current);
    timer.current = setTimeout(save, SAVE_AFTER_MS);
  };

  const remove = useCallback(() => {
    clearTimeout(timer.current);
    deleted.current = true;
    act(rpc("note.delete", { id: note.id }));
    onClose();
  }, [act, note.id, onClose]);

  const close = useCallback(() => {
    if (isEmptyNote(latest.current)) remove();
    else {
      save();
      onClose();
    }
  }, [remove, save, onClose]);

  // Leaving another way (the screen changes): what was typed is still saved.
  useEffect(() => save, [save]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (confirming) setConfirming(false);
      else close();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [confirming, close]);

  return (
    <div className="overlay tn-overlay" onMouseDown={close}>
      <div className="dialog tn-note" role="dialog" aria-label="Note" onMouseDown={(e) => e.stopPropagation()}>
        <div className="tn-note-head">
          <input
            className="tn-note-title"
            autoFocus={!note.title}
            value={title}
            placeholder="Title"
            aria-label="Note title"
            onChange={(e) => {
              setTitle(e.target.value);
              changed();
            }}
          />
          <button className="icon-btn danger" title="Delete note" aria-label="Delete note" onClick={() => (isEmptyNote(latest.current) ? remove() : setConfirming(true))}>
            <Trash2 size={14} strokeWidth={1.75} />
          </button>
          <button className="icon-btn" title="Close  esc" aria-label="Close" onClick={close}>
            <X size={14} strokeWidth={1.75} />
          </button>
        </div>
        <textarea
          className="tn-note-body"
          autoFocus={!!note.title}
          value={body}
          placeholder="Write in Markdown…"
          aria-label="Note text"
          spellCheck
          onChange={(e) => {
            setBody(e.target.value);
            changed();
          }}
        />
        <div className="tn-note-foot">
          <span>Markdown · saved as you type</span>
          Edited {ago(note.updatedAt)}
        </div>
      </div>
      {confirming && (
        <div className="confirm" onMouseDown={(e) => (e.stopPropagation(), setConfirming(false))}>
          <div className="confirm-box" role="alertdialog" aria-label="Delete note" onMouseDown={(e) => e.stopPropagation()}>
            <h3>Delete “{noteName(latest.current)}”?</h3>
            <p>The note is removed from the project. This cannot be undone.</p>
            <div className="confirm-foot">
              <button className="btn sm" autoFocus onClick={() => setConfirming(false)}>
                Cancel
              </button>
              <button className="btn sm danger-btn" onClick={remove}>
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
