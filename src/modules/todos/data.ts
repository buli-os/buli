import { useStore } from "../../store";
import type { Snapshot } from "../../types";
import type { Note, Todo } from "./types";

export interface TodosData {
  /** Every project's, newest first. */
  todos: Todo[];
  /** Every project's, the one edited last first. */
  notes: Note[];
}

const none: TodosData = { todos: [], notes: [] };

/** The module's share of the snapshot. */
export const todosData = (snap: Snapshot): TodosData => (snap.modules?.todos as TodosData | undefined) ?? none;

export function useTodosData(): TodosData {
  return todosData(useStore().snap);
}
