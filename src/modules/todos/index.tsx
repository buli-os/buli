import { ListTodo } from "lucide-react";
import type { BuliModule, ScreenProps } from "../types";
import { todosData } from "./data";
import { openCount } from "./model";
import { Todos } from "./Todos";
import "./styles.css";

function Screen({ ctx, project, state, setState }: ScreenProps) {
  return <Todos project={project} sessions={ctx.snap.sessions} state={state} setState={setState} onOpenSession={ctx.openSession} onStart={ctx.startSession} />;
}

export const todos: BuliModule = {
  id: "todos",
  name: "Notes",
  description: "A project's to-do list and free notes, shared by its spaces. Send a to-do to a new session.",
  offNote: "To-dos and notes are kept.",
  icon: ListTodo,
  // It belongs to the project: the same list in every one of its spaces.
  spaces: "all",
  Screen,
  nav: { label: "Notes", slot: "list", hint: "⇧⌘T", badge: (snap, space) => openCount(todosData(snap), space.projectId) },
  commands: [{ id: "todos", label: "Go to Notes", icon: ListTodo, hint: "⇧⌘T", run: (ctx) => ctx.open("todos") }],
  shortcuts: [{ key: "t", shift: true, run: (ctx) => (ctx.mode === "todos" ? ctx.close() : ctx.open("todos")) }],
};
