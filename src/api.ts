import type { Attachment } from "./types";

/**
 * Client for the Buli daemon: commands over `POST /rpc`, events over a WebSocket.
 * The daemon is the source of truth; nothing durable lives in the browser.
 */

export interface DaemonInfo {
  url: string;
  token: string;
}

type Listener = (event: { type: string; [k: string]: unknown }) => void;

let info: DaemonInfo | null = null;
let socket: WebSocket | null = null;
let closed = false;
const listeners = new Set<Listener>();

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    __BULI__?: DaemonInfo;
  }
}

export const isTauri = () => typeof window !== "undefined" && !!window.__TAURI_INTERNALS__;

/** Where the daemon listens: asked from the Tauri shell, or from the dev env in a browser. */
async function resolve(): Promise<DaemonInfo> {
  if (window.__BULI__) return window.__BULI__;
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    const d = await invoke<{ port: number; token: string }>("daemon_info");
    return { url: `http://127.0.0.1:${d.port}`, token: d.token };
  }
  const q = new URLSearchParams(location.search);
  return {
    url: q.get("daemon") ?? import.meta.env.VITE_BULI_DAEMON_URL ?? "http://127.0.0.1:4317",
    token: q.get("token") ?? import.meta.env.VITE_BULI_DAEMON_TOKEN ?? "dev",
  };
}

export async function connect(): Promise<void> {
  info = await resolve();
  closed = false;
  // Fail fast with a clear error if the daemon is not there.
  const res = await fetch(`${info.url}/health`).catch(() => null);
  if (!res || !res.ok) throw new Error(`Cannot reach the Buli daemon at ${info.url}`);
  openSocket();
}

function openSocket() {
  if (!info || closed) return;
  const ws = new WebSocket(`${info.url.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(info.token)}`);
  socket = ws;
  ws.onopen = () => emit({ type: "connected" });
  ws.onmessage = (m) => {
    try {
      emit(JSON.parse(m.data));
    } catch {
      /* ignore malformed frames */
    }
  };
  ws.onclose = () => {
    if (socket !== ws) return;
    emit({ type: "disconnected" });
    if (!closed) setTimeout(openSocket, 800);
  };
  ws.onerror = () => ws.close();
}

function emit(e: { type: string; [k: string]: unknown }) {
  for (const l of [...listeners]) l(e);
}

export function onEvent(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export class RpcError extends Error {}

export async function rpc<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!info) throw new RpcError("Not connected to the Buli daemon");
  let res: Response;
  try {
    res = await fetch(`${info.url}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${info.token}` },
      body: JSON.stringify({ method, params }),
    });
  } catch {
    throw new RpcError("The Buli daemon is not reachable");
  }
  if (res.status === 401) throw new RpcError("The Buli daemon refused the connection (bad token)");
  const body = await res.json();
  if (body.error) throw new RpcError(body.error);
  return body.result as T;
}

/** Store bytes that have no path on disk (a pasted screenshot, a browser drop) so they can be attached. */
export async function upload(file: Blob, name: string): Promise<Attachment> {
  if (!info) throw new RpcError("Not connected to the Buli daemon");
  let res: Response;
  try {
    res = await fetch(`${info.url}/upload?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", authorization: `Bearer ${info.token}` },
      body: file,
    });
  } catch {
    throw new RpcError("The Buli daemon is not reachable");
  }
  if (res.status === 413) throw new RpcError(`${name} is larger than 25 MB and wasn't attached.`);
  if (res.status === 401) throw new RpcError("The Buli daemon refused the connection (bad token)");
  const body = await res.json();
  if (body.error) throw new RpcError(body.error);
  return body.result as Attachment;
}

/** Describe paths on disk (file, folder or image, size). Missing paths are left out. */
export const statPaths = (paths: string[]) => rpc<Attachment[]>("files.stat", { paths });

/**
 * The screen stream of a session's simulator: JPEG frames as binary messages, events as JSON
 * text. Touches and keys go back on the same socket.
 */
export function openSimSocket(sessionId: string): WebSocket {
  if (!info) throw new RpcError("Not connected to the Buli daemon");
  const ws = new WebSocket(`${info.url.replace(/^http/, "ws")}/sim/${encodeURIComponent(sessionId)}?token=${encodeURIComponent(info.token)}`);
  ws.binaryType = "blob";
  return ws;
}

export function disconnect() {
  closed = true;
  socket?.close();
}

/** Native folder picker in the desktop app; `null` in a plain browser (the user types the path). */
export async function pickFolder(): Promise<string | null> {
  if (!isTauri()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const r = await open({ directory: true, multiple: false, title: "Choose a repository folder" });
  return typeof r === "string" ? r : null;
}

/** Native file picker; returns absolute paths, or `null` in a plain browser. */
export async function pickFiles(): Promise<string[] | null> {
  if (!isTauri()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const r = await open({ multiple: true, title: "Attach files" });
  if (!r) return [];
  return Array.isArray(r) ? r : [r];
}
