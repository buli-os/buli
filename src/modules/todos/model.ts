/** Pure helpers of Notes: what a project's lists hold and what a to-do sends to a session. Unit-tested. */
import type { TodosData } from "./data";
import type { Filter, Note, Todo } from "./types";

/** The longest session title made from a to-do. */
export const TITLE_MAX = 60;

/** Still to do, newest first. */
export const openTodos = (d: TodosData, projectId: string): Todo[] => d.todos.filter((t) => t.projectId === projectId && t.doneAt == null).sort((a, b) => b.createdAt - a.createdAt);

/** Checked, the one checked last first. */
export const doneTodos = (d: TodosData, projectId: string): Todo[] => d.todos.filter((t) => t.projectId === projectId && t.doneAt != null).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));

/** The one edited last first. */
export const projectNotes = (d: TodosData, projectId: string): Note[] => d.notes.filter((n) => n.projectId === projectId).sort((a, b) => b.updatedAt - a.updatedAt);

/** The count beside the sidebar entry: what is still to do in the project. Notes do not count. */
export const openCount = (d: TodosData, projectId: string): number => d.todos.reduce((n, t) => n + (t.projectId === projectId && t.doneAt == null ? 1 : 0), 0);

/** Under the screen's title. */
export const headline = (open: number): string => (open === 0 ? "Nothing to do" : `${open} to do`);

export const isFilter = (v: unknown): v is Filter => v === "all" || v === "todo" || v === "notes";

/** A session title from a to-do: its first line, cut at a word when it is long. */
export function sessionTitle(text: string): string {
  const line = text.trim().split("\n")[0].trim();
  if (line.length <= TITLE_MAX) return line;
  const cut = line.slice(0, TITLE_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** What the New session dialog opens with for a to-do; `todoId` lets the daemon link the two. */
export function todoStart(t: Todo): { title: string; firstMessage: string; params: { todoId: string }; editMessage: true } {
  return { title: sessionTitle(t.text), firstMessage: t.text.trim(), params: { todoId: t.id }, editMessage: true };
}

/** What a note's card is called: its title, or else its first line of text without the Markdown marks. */
export function noteName(n: Pick<Note, "title" | "body">): string {
  if (n.title.trim()) return n.title.trim();
  const line = n.body.split("\n").map((l) => l.replace(/^\s*(#{1,6}|[-*+>]|\d+\.)\s+/, "").trim()).find((l) => l);
  return line ?? "Untitled";
}

/** Nothing written: not worth keeping when its editor closes. */
export const isEmptyNote = (n: Pick<Note, "title" | "body">): boolean => !n.title.trim() && !n.body.trim();
