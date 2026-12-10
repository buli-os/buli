/**
 * The IDE's editor: CodeMirror 6 with VS Code's keyboard habits. Built as plain functions so
 * an `EditorState` (text, undo history, selection) can outlive its view while the tab is hidden.
 */
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { addCursorAbove, addCursorBelow, copyLineDown, copyLineUp, cursorMatchingBracket, defaultKeymap, deleteLine, history, historyKeymap, indentWithTab, insertBlankLine, moveLineDown, moveLineUp, redo, redoDepth, toggleBlockComment, toggleComment, undo, undoDepth } from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { gotoLine, highlightSelectionMatches, openSearchPanel, searchKeymap } from "@codemirror/search";
import { EditorSelection, EditorState, Prec, RangeSetBuilder, StateEffect, StateField, type Extension, type Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, drawSelection, dropCursor, EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection, type Command } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

/** What the editor calls back into. One mutable object per IDE, so saved states never hold stale closures. */
export interface EditorHooks {
  save: (path: string) => void;
  /** ⌘L: the selection for the chat, or `null` to just open it. */
  chat: (path: string, sel: { from: number; to: number; text: string } | null) => void;
  /** Every transaction: keeps the IDE's copy of the state and the dirty flag current. */
  update: (path: string, state: EditorState, docChanged: boolean) => void;
}

function language(path: string): Extension {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (["ts", "mts", "cts"].includes(ext)) return javascript({ typescript: true });
  if (ext === "tsx") return javascript({ typescript: true, jsx: true });
  if (["js", "mjs", "cjs"].includes(ext)) return javascript();
  if (ext === "jsx") return javascript({ jsx: true });
  if (ext === "rs") return rust();
  if (["css", "scss"].includes(ext)) return css();
  if (["json", "jsonc"].includes(ext)) return json();
  if (["md", "mdx", "markdown"].includes(ext)) return markdown();
  if (ext === "py") return python();
  if (["html", "htm", "svg", "xml"].includes(ext)) return html();
  return [];
}

/** The same colours as the read-only views (tk-* in styles.css). */
const highlight = HighlightStyle.define([
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], class: "tk-c" },
  { tag: [t.string, t.special(t.string), t.regexp, t.escape], class: "tk-s" },
  { tag: [t.number, t.bool, t.null, t.atom], class: "tk-n" },
  { tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.operatorKeyword, t.modifier, t.self], class: "tk-k" },
  { tag: [t.tagName, t.typeName, t.className, t.namespace], class: "tk-t" },
  { tag: [t.heading], class: "tk-k" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], class: "tk-f" },
  { tag: t.invalid, class: "tk-x" },
]);

/* ---------- Lines this checkout added, kept in place while the text is edited ---------- */

export const setAdded = StateEffect.define<number[]>();
const addedLine = Decoration.line({ class: "cm-added" });
const addedDeco = (state: EditorState, lines: number[]) => {
  const b = new RangeSetBuilder<Decoration>();
  for (const n of [...lines].sort((a, b) => a - b)) if (n >= 1 && n <= state.doc.lines) b.add(state.doc.line(n).from, state.doc.line(n).from, addedLine);
  return b.finish();
};
const addedField = (initial: number[]) =>
  StateField.define<DecorationSet>({
    create: (s) => addedDeco(s, initial),
    update: (deco, tr) => {
      for (const e of tr.effects) if (e.is(setAdded)) return addedDeco(tr.state, e.value);
      return deco.map(tr.changes);
    },
    provide: (f) => EditorView.decorations.from(f),
  });

/* ---------- VS Code habits CodeMirror does not have by default ---------- */

/**
 * Where ⌘Z stops: VS Code's rules (`shouldPushStackElementBetween` in its cursor type operations)
 * instead of CodeMirror's "a whole burst of edits is one step". Typing and deleting are separate
 * steps, a new step starts with each word (the space before it goes with it) and each new line,
 * and anything else (a deleted line, a cut, a paste, a replaced selection) is a step of its own.
 */
type EditKind = "word" | "space" | "spaces" | "delLeft" | "delRight" | "other";
const editKind = (tr: Transaction): EditKind => {
  if (tr.isUserEvent("delete.backward")) return "delLeft";
  if (tr.isUserEvent("delete.forward")) return "delRight";
  if (!tr.isUserEvent("input.type")) return "other";
  let kind: EditKind | undefined;
  tr.changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    const text = inserted.toString();
    const k: EditKind = to > from || text.includes("\n") ? "other" : !/^[ \t]+$/.test(text) ? "word" : from > 0 && /[ \t]/.test(tr.startState.sliceDoc(from - 1, from)) ? "spaces" : "space";
    kind = kind && kind !== k ? "other" : k;
  });
  return kind ?? "other";
};
const lastEdit = StateField.define<EditKind>({
  create: () => "other",
  update: (last, tr) => (tr.docChanged ? editKind(tr) : tr.selection ? "other" : last),
});
const joinsUndoStep = (tr: Transaction, adjacent: boolean) => {
  if (!adjacent) return false;
  const prev = tr.startState.field(lastEdit, false) ?? "other";
  const cur = editKind(tr);
  if (prev === "other" || cur === "other") return false;
  const typing = (k: EditKind) => k === "word" || k === "space" || k === "spaces";
  if (typing(prev) !== typing(cur)) return false;
  // A space goes with the word that follows it.
  if (prev === "space") return typing(cur);
  const norm = (k: EditKind) => (k === "spaces" ? "space" : k);
  return norm(prev) === norm(cur);
};

/**
 * WebKit's own undo, run for a text field next to the editor (the file filter, the chat), also
 * reaches the code it remembers typing into. Only the focused editor answers it.
 */
const ownUndoOnly = Prec.highest(
  EditorView.domEventHandlers({
    beforeinput(e, view) {
      if ((e.inputType !== "historyUndo" && e.inputType !== "historyRedo") || view.hasFocus) return false;
      e.preventDefault();
      return true;
    },
  }),
);

/** ⌘Z / ⇧⌘Z from outside the editor (a tab or the file tree has the focus): same history. */
export const undoIn = (view: EditorView) => undo(view);
export const redoIn = (view: EditorView) => redo(view);
/** Whether ⌘Z or ⇧⌘Z would do something: such a buffer is worth keeping once its tab is closed. */
export const hasHistory = (state: EditorState) => undoDepth(state) > 0 || redoDepth(state) > 0;

/** ⌘X / ⌘C with nothing selected take the whole line. */
const lineClipboard =
  (cut: boolean): Command =>
  (view) => {
    if (!view.state.selection.ranges.every((r) => r.empty)) return false;
    const lines = [...new Set(view.state.selection.ranges.map((r) => view.state.doc.lineAt(r.head).number))].map((n) => view.state.doc.line(n));
    void navigator.clipboard.writeText(lines.map((l) => l.text + "\n").join(""));
    return cut && !view.state.readOnly ? deleteLine(view) : true;
  };

/** ⇧⌘↵: a new line above the cursor, VS Code style. */
const insertLineAbove: Command = (view) => {
  if (view.state.readOnly) return false;
  const tr = view.state.changeByRange((r) => {
    const line = view.state.doc.lineAt(r.head);
    const indent = /^\s*/.exec(line.text)![0];
    return { changes: { from: line.from, insert: indent + view.state.lineBreak }, range: EditorSelection.cursor(line.from + indent.length) };
  });
  view.dispatch(view.state.update(tr, { scrollIntoView: true, userEvent: "input" }));
  return true;
};

const vscodeKeys = (path: string, hooks: EditorHooks) =>
  Prec.highest(
    keymap.of([
      { key: "Mod-s", preventDefault: true, run: () => (hooks.save(path), true) },
      {
        key: "Mod-l",
        preventDefault: true,
        run: (view) => {
          const r = view.state.selection.main;
          if (r.empty) hooks.chat(path, null);
          else {
            const from = view.state.doc.lineAt(r.from).number;
            const to = view.state.doc.lineAt(r.to > r.from && view.state.doc.lineAt(r.to).from === r.to ? r.to - 1 : r.to).number;
            hooks.chat(path, { from, to, text: view.state.sliceDoc(r.from, r.to) });
            view.dispatch({ selection: EditorSelection.cursor(r.head) });
          }
          return true;
        },
      },
      { key: "Mod-Shift-k", run: deleteLine, preventDefault: true },
      { key: "Mod-x", run: lineClipboard(true) },
      { key: "Mod-c", run: lineClipboard(false) },
      { key: "Mod-Enter", run: insertBlankLine },
      { key: "Mod-Shift-Enter", run: insertLineAbove },
      { key: "Alt-ArrowUp", run: moveLineUp },
      { key: "Alt-ArrowDown", run: moveLineDown },
      { key: "Shift-Alt-ArrowUp", run: copyLineUp },
      { key: "Shift-Alt-ArrowDown", run: copyLineDown },
      { key: "Mod-Alt-ArrowUp", run: addCursorAbove },
      { key: "Mod-Alt-ArrowDown", run: addCursorBelow },
      { key: "Mod-/", run: toggleComment },
      { key: "Shift-Alt-a", run: toggleBlockComment },
      { key: "Mod-Shift-\\", run: cursorMatchingBracket },
      { key: "Ctrl-g", run: gotoLine },
      { key: "Mod-Alt-f", run: openSearchPanel },
      { key: "Mod-y", run: redo },
    ]),
  );

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "13.5px", backgroundColor: "var(--bg)", color: "var(--fg)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.7", letterSpacing: "0" },
  ".cm-content": { padding: "8px 0 40px", caretColor: "var(--fg)" },
  ".cm-gutters": { backgroundColor: "var(--bg)", color: "var(--fg-4)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "40px", padding: "0 12px 0 8px" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--fg) 4%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--fg-2)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--fg)", borderLeftWidth: "1.5px" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "color-mix(in srgb, var(--blue) 24%, transparent) !important" },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--blue) 12%, transparent)" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "color-mix(in srgb, var(--fg) 12%, transparent)", outline: "none" },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--amber) 28%, transparent)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, var(--amber) 55%, transparent)" },
  ".cm-foldGutter .cm-gutterElement": { padding: "0 4px", color: "var(--fg-4)" },
  ".cm-panels": { backgroundColor: "var(--bg-sidebar)", color: "var(--fg)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--line)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--line)" },
  ".cm-tooltip": { backgroundColor: "var(--bg-elev)", border: "1px solid var(--line-strong)", borderRadius: "6px", boxShadow: "var(--shadow-pop)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--bg-active)", color: "var(--fg)" },
  ".cm-foldPlaceholder": { backgroundColor: "var(--bg-muted)", border: "none", color: "var(--fg-3)" },
});

export function createEditorState(opts: { path: string; text: string; readOnly: boolean; added: number[]; hooks: EditorHooks }): EditorState {
  const { path, hooks } = opts;
  return EditorState.create({
    doc: opts.text,
    extensions: [
      lineNumbers(),
      foldGutter(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      lastEdit,
      ownUndoOnly,
      history({ joinToEvent: joinsUndoStep }),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      // VS Code: ⌥-click adds a cursor, ⇧⌥-drag selects a column.
      EditorView.clickAddsSelectionRange.of((e) => e.altKey && !e.shiftKey),
      rectangularSelection({ eventFilter: (e) => e.altKey && e.shiftKey }),
      indentOnInput(),
      indentUnit.of(/\t/.test(opts.text.slice(0, 20000).split("\n").find((l) => /^\s+\S/.test(l)) ?? "") ? "\t" : /^ {4}\S/m.test(opts.text.slice(0, 20000)) && !/^ {2}\S/m.test(opts.text.slice(0, 20000)) ? "    " : "  "),
      EditorState.tabSize.of(path.endsWith(".rs") || path.endsWith(".py") ? 4 : 2),
      syntaxHighlighting(highlight),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      language(path),
      addedField(opts.added),
      EditorState.readOnly.of(opts.readOnly),
      EditorView.editable.of(!opts.readOnly),
      vscodeKeys(path, hooks),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, indentWithTab]),
      EditorView.updateListener.of((u) => {
        if (u.docChanged || u.selectionSet || u.transactions.length) hooks.update(path, u.state, u.docChanged);
      }),
      theme,
    ],
  });
}

/** Replace the text with what is on disk now, as one small change (keeps undo, cursor and scroll). */
export function reloadText(view: EditorView, text: string, added: number[]) {
  const cur = view.state.doc.toString();
  if (cur === text) return view.dispatch({ effects: setAdded.of(added) });
  let start = 0;
  while (start < cur.length && start < text.length && cur[start] === text[start]) start++;
  let endA = cur.length;
  let endB = text.length;
  while (endA > start && endB > start && cur[endA - 1] === text[endB - 1]) {
    endA--;
    endB--;
  }
  view.dispatch({ changes: { from: start, to: endA, insert: text.slice(start, endB) }, userEvent: "reload" });
  view.dispatch({ effects: setAdded.of(added) });
}
