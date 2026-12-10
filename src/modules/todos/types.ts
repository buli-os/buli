/** A line of a project's to-do list. */
export interface Todo {
  id: string;
  projectId: string;
  text: string;
  /** When it was checked; null while it is still to do. */
  doneAt: number | null;
  /** The session it was last sent to, while that session exists. */
  sessionId: string | null;
  createdAt: number;
}

/** A free note of a project, written in Markdown. */
export interface Note {
  id: string;
  projectId: string;
  title: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

export type Filter = "all" | "todo" | "notes";
