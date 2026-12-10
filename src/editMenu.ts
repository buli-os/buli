/**
 * Edit › Undo and Redo of the desktop app. The native items only know what was typed into a
 * field, so the shell hands ⌘Z / ⇧⌘Z to the page instead (`window.__buliEdit`), as VS Code does:
 * a text field undoes natively, anything else is offered to whoever shows a document ("buli:edit").
 */
export type EditKind = "undo" | "redo";

declare global {
  interface Window {
    __buliEdit?: (kind: EditKind) => void;
  }
  interface WindowEventMap {
    "buli:edit": CustomEvent<EditKind>;
  }
}

// When the page did get the key and dealt with it, the menu must not do it a second time.
let handledAt = -1e9;
window.addEventListener("keydown", (e) => {
  if (e.defaultPrevented && e.metaKey && ["z", "y"].includes(e.key.toLowerCase())) handledAt = performance.now();
});

window.__buliEdit = (kind) => {
  if (performance.now() - handledAt < 150) return;
  const el = document.activeElement;
  const field = el?.closest("input, textarea, [contenteditable]");
  if (field && !field.classList.contains("cm-content")) document.execCommand(kind);
  else window.dispatchEvent(new CustomEvent("buli:edit", { detail: kind }));
};
