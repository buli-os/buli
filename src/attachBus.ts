/**
 * Lets something outside a session's message box (the simulator panel's Screenshot button)
 * hand it files. The session view that shows the box listens; with no box on screen nobody
 * does, and the caller is told so.
 */
import type { Attachment } from "./types";

type Listener = (files: Attachment[]) => boolean;

const listeners = new Map<string, Set<Listener>>();

export function onAttach(sessionId: string, fn: Listener): () => void {
  const set = listeners.get(sessionId) ?? new Set<Listener>();
  set.add(fn);
  listeners.set(sessionId, set);
  return () => {
    set.delete(fn);
    if (set.size === 0) listeners.delete(sessionId);
  };
}

/** Returns false when no message box of that session is listening. */
export function attachTo(sessionId: string, files: Attachment[]): boolean {
  const set = listeners.get(sessionId);
  if (!set || set.size === 0) return false;
  return [...set].map((fn) => fn(files)).some(Boolean);
}
