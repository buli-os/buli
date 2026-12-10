import { describe, expect, it } from "vitest";
import type { TodosData } from "../modules/todos/data";
import { doneTodos, headline, isEmptyNote, isFilter, noteName, openCount, openTodos, projectNotes, sessionTitle, todoStart } from "../modules/todos/model";
import type { Note, Todo } from "../modules/todos/types";

const todo = (id: string, extra: Partial<Todo> = {}): Todo => ({ id, projectId: "p1", text: id, doneAt: null, sessionId: null, createdAt: 0, ...extra });
const note = (id: string, extra: Partial<Note> = {}): Note => ({ id, projectId: "p1", title: id, body: "", createdAt: 0, updatedAt: 0, ...extra });

const data: TodosData = {
  todos: [
    todo("old", { createdAt: 1 }),
    todo("new", { createdAt: 5 }),
    todo("done-first", { createdAt: 2, doneAt: 10 }),
    todo("done-last", { createdAt: 3, doneAt: 20 }),
    todo("theirs", { projectId: "p2", createdAt: 9 }),
    todo("theirs-done", { projectId: "p2", doneAt: 30 }),
  ],
  notes: [note("stale", { updatedAt: 1 }), note("fresh", { updatedAt: 7 }), note("theirs", { projectId: "p2", updatedAt: 9 })],
};

describe("a project's lists", () => {
  it("to do: the project's unchecked to-dos, newest first", () => {
    expect(openTodos(data, "p1").map((t) => t.id)).toEqual(["new", "old"]);
    expect(openTodos(data, "p2").map((t) => t.id)).toEqual(["theirs"]);
    expect(openTodos(data, "nope")).toEqual([]);
  });

  it("done: the one checked last first", () => {
    expect(doneTodos(data, "p1").map((t) => t.id)).toEqual(["done-last", "done-first"]);
  });

  it("notes: the one edited last first", () => {
    expect(projectNotes(data, "p1").map((n) => n.id)).toEqual(["fresh", "stale"]);
  });

  it("the sidebar counts what is still to do in the project, not the notes", () => {
    expect(openCount(data, "p1")).toBe(2);
    expect(openCount(data, "p2")).toBe(1);
    expect(openCount({ todos: [], notes: data.notes }, "p1")).toBe(0);
  });

  it("says how much is left", () => {
    expect(headline(0)).toBe("Nothing to do");
    expect(headline(1)).toBe("1 to do");
    expect(headline(5)).toBe("5 to do");
  });

  it("knows its filters, and falls back on anything else", () => {
    expect(["all", "todo", "notes"].every(isFilter)).toBe(true);
    expect(isFilter("done")).toBe(false);
    expect(isFilter(undefined)).toBe(false);
  });
});

describe("a to-do sent to a session", () => {
  it("a short to-do is the title as it is", () => {
    expect(sessionTitle("  Daily backup ")).toBe("Daily backup");
  });

  it("a long one is cut at a word, within 60 characters", () => {
    const t = sessionTitle("Redo the demo video (me explaining every feature) and the store screenshots");
    expect(t).toBe("Redo the demo video (me explaining every feature) and the…");
    expect(t.length).toBeLessThanOrEqual(61);
  });

  it("a long word is cut where it must", () => {
    expect(sessionTitle("x".repeat(80))).toBe(`${"x".repeat(60)}…`);
  });

  it("only the first line names the session", () => {
    expect(sessionTitle("Daily backup\nwith a restore screen")).toBe("Daily backup");
  });

  it("opens the dialog with the whole text to edit, and tells the daemon which to-do it is", () => {
    expect(todoStart(todo("t1", { text: " Daily backup\nwith a restore screen " }))).toEqual({
      title: "Daily backup",
      firstMessage: "Daily backup\nwith a restore screen",
      params: { todoId: "t1" },
      editMessage: true,
    });
  });
});

describe("a note", () => {
  it("is called by its title", () => {
    expect(noteName({ title: " Features to add ", body: "# Something else" })).toBe("Features to add");
  });

  it("or by its first line of text, without the Markdown marks", () => {
    expect(noteName({ title: "", body: "\n\n## Candidates\n- Mail loops" })).toBe("Candidates");
    expect(noteName({ title: " ", body: "- Mail loops" })).toBe("Mail loops");
    expect(noteName({ title: "", body: "1. First" })).toBe("First");
    expect(noteName({ title: "", body: "Plain #1 idea" })).toBe("Plain #1 idea");
  });

  it("or Untitled when nothing is written", () => {
    expect(noteName({ title: "", body: " \n " })).toBe("Untitled");
  });

  it("is empty with neither title nor text", () => {
    expect(isEmptyNote({ title: " ", body: "\n" })).toBe(true);
    expect(isEmptyNote({ title: "A", body: "" })).toBe(false);
    expect(isEmptyNote({ title: "", body: "a" })).toBe(false);
  });
});
