import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { connect, onEvent, rpc } from "./api";
import type { JournalItem, Snapshot } from "./types";

/** A button shown in the toast, e.g. Undo. */
export interface ToastAction {
  label: string;
  run: () => void;
}

interface Ctx {
  snap: Snapshot;
  /** Bumps every time the daemon reports a change; queries depending on it refetch. */
  version: number;
  online: boolean;
  toast: (text: string, action?: ToastAction | ToastAction[]) => void;
  /** Run an action; a failure is shown to the user instead of being swallowed. */
  act: <T>(p: Promise<T> | (() => Promise<T>), ok?: string, action?: ToastAction | ToastAction[]) => Promise<T | undefined>;
}

const StoreCtx = createContext<Ctx | null>(null);

export function useStore(): Ctx {
  const c = useContext(StoreCtx);
  if (!c) throw new Error("useStore outside of StoreProvider");
  return c;
}

interface ToastState {
  text: string;
  actions: ToastAction[];
  /** Distinguishes two identical toasts in a row so the timer restarts. */
  id: number;
}

export function StoreProvider({ children, fallback }: { children: React.ReactNode; fallback: (state: { error?: string; retry: () => void }) => React.ReactNode }) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [version, setVersion] = useState(0);
  const [online, setOnline] = useState(false);
  const [error, setError] = useState<string>();
  const [toastState, setToastState] = useState<ToastState>();
  const [hovered, setHovered] = useState(false);
  const timer = useRef<number>(0);
  const toastSeq = useRef(0);

  const toast = useCallback((text: string, action?: ToastAction | ToastAction[]) => setToastState({ text, actions: action ? [action].flat() : [], id: ++toastSeq.current }), []);

  const refresh = useCallback(async () => {
    try {
      setSnap(await rpc<Snapshot>("snapshot"));
      setVersion((v) => v + 1);
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  const boot = useCallback(async () => {
    setError(undefined);
    try {
      await connect();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }, [refresh]);

  useEffect(() => {
    boot();
    return onEvent((e) => {
      if (e.type === "connected") {
        setOnline(true);
        refresh();
      } else if (e.type === "disconnected") setOnline(false);
      else if (e.type === "changed" || e.type === "resync") {
        // Coalesce bursts of changes into one refetch.
        clearTimeout(timer.current);
        timer.current = window.setTimeout(refresh, 60);
      } else if (e.type === "toast") toast(String(e.text));
    });
  }, [boot, refresh, toast]);

  // A toast with an action stays longer, and never disappears under the pointer.
  useEffect(() => {
    if (!toastState || hovered) return;
    const t = setTimeout(() => setToastState(undefined), toastState.actions.length ? 6000 : 3200);
    return () => clearTimeout(t);
  }, [toastState, hovered]);

  useEffect(() => {
    if (!toastState) setHovered(false);
  }, [toastState]);

  const act = useCallback<Ctx["act"]>(
    async (p, ok, action) => {
      try {
        const r = await (typeof p === "function" ? p() : p);
        if (ok) toast(ok, action);
        return r;
      } catch (e) {
        toast((e as Error).message);
        return undefined;
      }
    },
    [toast],
  );

  if (!snap) return <>{fallback({ error, retry: boot })}</>;
  return (
    <StoreCtx.Provider value={{ snap, version, online, toast, act }}>
      {children}
      {toastState && (
        <div className={toastState.actions.length ? "toast app-toast has-action" : "toast app-toast"} role="status" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
          {toastState.text}
          {toastState.actions.map((a) => (
            <button
              key={a.label}
              className="toast-action"
              onClick={() => {
                setToastState(undefined);
                a.run();
              }}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
      {!online && <div className="offline-bar">Reconnecting to the Buli daemon…</div>}
    </StoreCtx.Provider>
  );
}

/** Fetch something from the daemon and keep it fresh as the store changes. */
export function useQuery<T>(method: string | null, params: Record<string, unknown>, opts: { live?: boolean; reloadOn?: (e: { type: string; [k: string]: unknown }) => boolean } = {}) {
  const { version } = useStore();
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(!!method);
  const key = method ? `${method}:${JSON.stringify(params)}` : "";
  const seq = useRef(0);

  const reload = useCallback(async () => {
    if (!method) return;
    const mine = ++seq.current;
    try {
      const r = await rpc<T>(method, params);
      if (mine === seq.current) {
        setData(r);
        setError(undefined);
      }
    } catch (e) {
      if (mine === seq.current) setError((e as Error).message);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    setData(undefined);
    setLoading(!!method);
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    if (opts.live !== false) reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);

  // Extra events that make this query stale (e.g. Git Tree's `git` events).
  const reloadOn = useRef(opts.reloadOn);
  reloadOn.current = opts.reloadOn;
  useEffect(() => onEvent((e) => reloadOn.current?.(e) && reload()), [reload]);

  return { data, error, loading, reload };
}

/**
 * A session's journal: replayed from the daemon, then kept live. Rows are keyed by `seq`, so a
 * row streamed in several revisions is updated in place and a reconnect never duplicates anything.
 */
export function useJournal(sessionId: string) {
  const [items, setItems] = useState<JournalItem[]>([]);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let alive = true;
    setItems([]);
    setReady(false);
    const merge = (rows: JournalItem[]) =>
      setItems((cur) => {
        if (!rows.length) return cur;
        const map = new Map(cur.map((r) => [r.seq, r]));
        for (const r of rows) {
          const old = map.get(r.seq);
          if (!old || r.revision >= old.revision) map.set(r.seq, r);
        }
        return [...map.values()].sort((a, b) => a.seq - b.seq);
      });
    const load = () =>
      rpc<JournalItem[]>("journal.list", { sessionId, after: 0 })
        .then((rows) => {
          if (!alive) return;
          merge(rows);
          setReady(true);
        })
        .catch(() => alive && setReady(true));
    load();
    const off = onEvent((e) => {
      if (e.type === "journal" && e.sessionId === sessionId) merge([e.item as JournalItem]);
      // After a reconnect, rows may have been added or revised while we were away.
      else if (e.type === "connected" || e.type === "resync") load();
    });
    return () => {
      alive = false;
      off();
    };
  }, [sessionId]);

  return { items, ready };
}
