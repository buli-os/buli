import { useEffect, useRef, useState, type RefObject } from "react";
import { isTauri } from "./api";

interface Handlers {
  /** Desktop app: absolute paths of what was dropped (files and folders). */
  onPaths: (paths: string[]) => void;
  /** Browser: the dropped files' bytes (they have no path). */
  onFiles: (files: File[]) => void;
  /** Browser: a folder was dropped, which a browser cannot hand over. */
  onFolder?: () => void;
}

/** True when the point (CSS pixels) lands on `el` itself, not on something drawn over it (a dialog, a viewer). */
const hits = (el: HTMLElement | null, x: number, y: number) => {
  if (!el) return false;
  const top = document.elementFromPoint(x, y);
  return !!top && el.contains(top);
};

/**
 * Files dragged from Finder onto `target`. Returns whether a drag is over it right now.
 *
 * In the desktop app the webview never sees HTML5 file drops: Tauri delivers them natively, with
 * absolute paths and a window position in physical pixels. In a plain browser (dev, e2e) the
 * HTML5 events are used and the files come as bytes.
 */
export function useFileDrop(target: RefObject<HTMLElement | null>, handlers: Handlers, enabled = true): boolean {
  const [over, setOver] = useState(false);
  const h = useRef(handlers);
  h.current = handlers;
  const on = useRef(enabled);
  on.current = enabled;

  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let gone = false;
    let inside = false;
    (async () => {
      const { getCurrentWebview } = await import("@tauri-apps/api/webview");
      const off = await getCurrentWebview().onDragDropEvent((e) => {
        const p = e.payload;
        if (p.type === "leave") {
          inside = false;
          setOver(false);
          return;
        }
        const dpr = window.devicePixelRatio || 1;
        inside = on.current && hits(target.current, p.position.x / dpr, p.position.y / dpr);
        if (p.type === "drop") {
          setOver(false);
          if (inside && p.paths.length) h.current.onPaths(p.paths);
          inside = false;
        } else setOver(inside);
      });
      if (gone) off();
      else unlisten = off;
    })();
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [target]);

  useEffect(() => {
    if (isTauri()) return;
    const el = target.current;
    if (!el) return;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e) || !on.current) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      setOver(true);
    };
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget || !el.contains(e.relatedTarget as Node)) setOver(false);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e) || !on.current) return;
      e.preventDefault();
      setOver(false);
      const items = [...(e.dataTransfer?.items ?? [])].filter((i) => i.kind === "file");
      const folders = items.filter((i) => i.webkitGetAsEntry?.()?.isDirectory).length;
      if (folders) h.current.onFolder?.();
      const files = items.filter((i) => !i.webkitGetAsEntry?.()?.isDirectory).map((i) => i.getAsFile()).filter((f): f is File => !!f);
      if (files.length) h.current.onFiles(files);
    };
    el.addEventListener("dragenter", enter);
    el.addEventListener("dragover", enter);
    el.addEventListener("dragleave", leave);
    el.addEventListener("drop", drop);
    return () => {
      el.removeEventListener("dragenter", enter);
      el.removeEventListener("dragover", enter);
      el.removeEventListener("dragleave", leave);
      el.removeEventListener("drop", drop);
    };
  }, [target]);

  return over;
}
