import clsx from "clsx";
import { ArrowRight, Check, ChevronRight, MessageSquare, Plus, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { rpc } from "../../api";
import { Markdown } from "../../components/Markdown";
import { ago } from "../../lib";
import { useStore } from "../../store";
import type { Project, Session } from "../../types";
import type { StartSession } from "../types";
import { useTodosData } from "./data";
import { doneTodos, headline, isFilter, noteName, openTodos, projectNotes, todoStart } from "./model";
import { NoteEditor } from "./NoteEditor";
import type { Filter, Todo } from "./types";

interface Props {
  project: Project;
  sessions: Session[];
  /** Remembered across launches: the filter and whether Done is unfolded. */
  state: Record<string, unknown>;
  setState: (patch: Record<string, unknown>) => void;
  onOpenSession: (id: string) => void;
  /** Opens the New session dialog, prefilled. */
  onStart: (s: StartSession) => void;
}

const filters: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "todo", label: "To do" },
  { id: "notes", label: "Notes" },
];

export function Todos({ project, sessions, state, setState, onOpenSession, onStart }: Props) {
  const { act } = useStore();
  const data = useTodosData();
  const open = useMemo(() => openTodos(data, project.id), [data, project.id]);
  const done = useMemo(() => doneTodos(data, project.id), [data, project.id]);
  const notes = useMemo(() => projectNotes(data, project.id), [data, project.id]);
  const filter: Filter = isFilter(state.filter) ? state.filter : "all";
  const showDone = state.showDone === true;
  const [draft, setDraft] = useState("");
  const [noteId, setNoteId] = useState<string>();
  const openNote = notes.find((n) => n.id === noteId);
  const input = useRef<HTMLInputElement>(null);

  const addTodo = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    await act(rpc("todo.create", { projectId: project.id, text }));
  };
  const addNote = async (title = "") => {
    const r = await act(rpc<{ id: string }>("note.create", { projectId: project.id, title }));
    if (r) setNoteId(r.id);
  };

  const row = (t: Todo) => (
    <TodoRow
      key={t.id}
      todo={t}
      session={sessions.find((s) => s.id === t.sessionId)}
      onToggle={() => act(rpc("todo.update", { id: t.id, done: t.doneAt == null }))}
      onText={(text) => act(rpc("todo.update", { id: t.id, text }))}
      onDelete={() => act(rpc("todo.delete", { id: t.id }))}
      onSend={() => onStart(todoStart(t))}
      onOpenSession={onOpenSession}
    />
  );

  const nothing = open.length === 0 && done.length === 0 && notes.length === 0;

  return (
    <section className="todos" aria-label="Notes">
      <header className="tn-head" data-tauri-drag-region>
        <div className="tn-title">
          <h2>{project.name} · Todo &amp; Notes</h2>
          <span>{headline(open.length)}</span>
        </div>
        <div className="tn-seg" role="radiogroup" aria-label="Show">
          {filters.map((f) => (
            <button key={f.id} role="radio" aria-checked={filter === f.id} className={clsx(filter === f.id && "on")} onClick={() => setState({ filter: f.id })}>
              {f.label}
            </button>
          ))}
        </div>
      </header>
      <div className="tn-body">
        <div className="tn-col">
          <label className="tn-add">
            <Plus size={15} strokeWidth={1.75} />
            <input
              ref={input}
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Add a to-do…"
              aria-label="Add a to-do or a note"
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                e.preventDefault();
                if (e.metaKey) {
                  const title = draft.trim();
                  setDraft("");
                  addNote(title);
                } else addTodo();
              }}
            />
            <kbd>↵ to-do · ⌘↵ note</kbd>
          </label>

          {nothing ? (
            <div className="tn-empty">
              <b>No to-dos or notes in {project.name} yet</b>
              They are shared by every space of the project.
            </div>
          ) : (
            <>
              {filter !== "notes" && (
                <>
                  <h3 className="tn-h">
                    To do <span>{open.length}</span>
                  </h3>
                  {open.length > 0 ? <div className="tn-list">{open.map(row)}</div> : <div className="tn-none">Nothing to do. Type above and press ↵ to add one.</div>}
                  {done.length > 0 && (
                    <>
                      <button className="tn-h fold" aria-expanded={showDone} onClick={() => setState({ showDone: !showDone })}>
                        <ChevronRight size={12} className={clsx("tn-chev", showDone && "open")} />
                        Done <span>{done.length}</span>
                      </button>
                      {showDone && <div className="tn-list">{done.map(row)}</div>}
                    </>
                  )}
                </>
              )}
              {filter !== "todo" && (
                <>
                  <h3 className="tn-h">
                    Notes <span>{notes.length}</span>
                  </h3>
                  <div className="tn-grid">
                    {notes.map((n) => (
                      <div
                        key={n.id}
                        className="tn-card"
                        role="button"
                        tabIndex={0}
                        aria-label={`Open note ${noteName(n)}`}
                        onClick={() => setNoteId(n.id)}
                        onKeyDown={(e) => {
                          if (e.key !== "Enter" && e.key !== " ") return;
                          e.preventDefault();
                          setNoteId(n.id);
                        }}
                      >
                        <b>{noteName(n)}</b>
                        {/* Without a title the first line is already the card's name. */}
                        <Markdown text={n.title.trim() ? n.body : n.body.split("\n").slice(1).join("\n")} className="md tn-card-md" />
                        <small>{ago(n.updatedAt)}</small>
                      </div>
                    ))}
                    <button className="tn-card new" onClick={() => addNote()}>
                      <Plus size={15} strokeWidth={1.75} />
                      New note
                    </button>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
      {openNote && (
        <NoteEditor
          key={openNote.id}
          note={openNote}
          onClose={() => {
            setNoteId(undefined);
            input.current?.focus();
          }}
        />
      )}
    </section>
  );
}

interface RowProps {
  todo: Todo;
  /** The session it was sent to, when it still exists. */
  session?: Session;
  onToggle: () => void;
  onText: (text: string) => void;
  onDelete: () => void;
  onSend: () => void;
  onOpenSession: (id: string) => void;
}

function TodoRow({ todo, session, onToggle, onText, onDelete, onSend, onOpenSession }: RowProps) {
  const isDone = todo.doneAt != null;
  // The text being edited; undefined while the row only shows it.
  const [edit, setEdit] = useState<string>();

  const commit = () => {
    const text = edit?.trim();
    setEdit(undefined);
    // Emptied: left as it was. Deleting is the ✕.
    if (text && text !== todo.text) onText(text);
  };

  return (
    <div className={clsx("tn-row", isDone && "done", edit !== undefined && "editing")}>
      <button className="tn-check" role="checkbox" aria-checked={isDone} aria-label={isDone ? `Mark “${todo.text}” as to do` : `Mark “${todo.text}” as done`} onClick={onToggle}>
        {isDone && <Check size={10} strokeWidth={3} />}
      </button>
      {edit !== undefined ? (
        <input
          className="tn-text"
          autoFocus
          value={edit}
          aria-label="To-do text"
          onChange={(e) => setEdit(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") commit();
            if (e.key === "Escape") {
              e.stopPropagation();
              setEdit(undefined);
            }
          }}
        />
      ) : (
        <button className="tn-text" title="Edit" onClick={() => setEdit(todo.text)}>
          {todo.text}
        </button>
      )}
      {session && edit === undefined && (
        <button className="tn-chip" title={`Open the session “${session.title}”`} aria-label={`Open the session “${session.title}”`} onClick={() => onOpenSession(session.id)}>
          <MessageSquare size={13} strokeWidth={1.75} />
          <span>{session.title || "Untitled session"}</span>
        </button>
      )}
      {edit === undefined && (
        <span className="tn-act">
          {!isDone && (
            <button className="tn-send" title={session ? "Send to another new session" : "Send to a new session"} aria-label={`Send “${todo.text}” to a new session`} onClick={onSend}>
              <ArrowRight size={13} strokeWidth={1.75} />
              Session
            </button>
          )}
          <button className="icon-btn sm" title="Delete" aria-label={`Delete “${todo.text}”`} onClick={onDelete}>
            <X size={13} strokeWidth={1.75} />
          </button>
        </span>
      )}
    </div>
  );
}
