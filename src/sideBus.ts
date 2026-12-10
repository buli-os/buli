/**
 * Opens a tab in a session's side panel from anywhere (the Run button of the Review phase, the
 * header's simulator button). The app listens to show the panel; the panel of that session
 * listens to add or focus the tab. A request made while the panel is not on screen waits for it.
 */

export type SideKind = "changes" | "browser" | "files" | "terminal" | "simulator";

export interface SideTab {
  id: string;
  kind: SideKind;
  /** Browser: the page shown. */
  url?: string;
  /** Terminal: the environment it is attached to (none yet: it offers to run the app or open a shell). */
  envId?: string;
}

export interface SideOpen {
  kind: SideKind;
  url?: string;
  envId?: string;
  /** Make it the tab shown (default true). */
  focus?: boolean;
}

type Listener = (o: SideOpen) => void;

const panels = new Map<string, Listener>();
const pending = new Map<string, SideOpen[]>();
const apps = new Set<(sessionId: string) => void>();

export function openSide(sessionId: string, o: SideOpen) {
  for (const fn of apps) fn(sessionId);
  const panel = panels.get(sessionId);
  if (panel) panel(o);
  else pending.set(sessionId, [...(pending.get(sessionId) ?? []), o]);
}

/** The side panel of a session: receives the requests, including those made before it showed. */
export function onSideOpen(sessionId: string, fn: Listener): () => void {
  panels.set(sessionId, fn);
  const waiting = pending.get(sessionId);
  pending.delete(sessionId);
  waiting?.forEach(fn);
  return () => {
    if (panels.get(sessionId) === fn) panels.delete(sessionId);
  };
}

/** The app: shows the side panel of the session a request is for. */
export function onAnySideOpen(fn: (sessionId: string) => void): () => void {
  apps.add(fn);
  return () => apps.delete(fn);
}

/** `http://localhost:3000` for a `port:3000` resource. */
export const urlOfResource = (resource: string | null | undefined) => {
  const m = /^port:(\d+)$/.exec(resource ?? "");
  return m ? `http://localhost:${m[1]}` : undefined;
};

/** The first local URL a dev server prints (`Local: http://localhost:5173/`), colors stripped. */
export function localUrlIn(text: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  const m = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+[^\s'"<>)]*/.exec(plain);
  return m?.[0].replace("0.0.0.0", "localhost").replace(/[.,;]+$/, "");
}
