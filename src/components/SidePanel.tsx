import clsx from "clsx";
import { ArrowLeft, ArrowRight, ArrowUpRight, ChevronRight, Diff, Folder, FolderOpen, Globe, LoaderCircle, Maximize2, Minimize2, PanelRightClose, Play, Plus, RotateCw, Smartphone, SquareTerminal, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { isTauri, rpc } from "../api";
import { clampPanel } from "../sim";
import { onSideOpen, urlOfResource, type SideKind, type SideOpen, type SideTab } from "../sideBus";
import { useQuery, useStore } from "../store";
import type { Family, FileChange, Session } from "../types";
import { ChangesView } from "./ChangesView";
import { buildTree } from "../shared/fileTree";
import { TerminalTab } from "./RunPanel";
import { SimulatorPanel } from "./SimulatorPanel";

export const SIDE_DEFAULT = 440;

/** What the "+" menu offers, in its order, with the shortcuts the app binds. */
export const SIDE_KINDS: { kind: SideKind; label: string; icon: typeof Globe; keys?: string }[] = [
  { kind: "changes", label: "Changes", icon: Diff, keys: "⇧⌘D" },
  { kind: "browser", label: "Browser", icon: Globe, keys: "⇧⌘B" },
  { kind: "files", label: "Files", icon: Folder, keys: "⇧⌘F" },
  { kind: "terminal", label: "Terminal", icon: SquareTerminal, keys: "⌘J" },
  { kind: "simulator", label: "iOS Simulator", icon: Smartphone },
];
/** Kinds with at most one tab: opening them again shows the one there is. */
const SINGLE: SideKind[] = ["changes", "files", "simulator"];

interface SideState {
  tabs: SideTab[];
  active: string | null;
}
const stateKey = (sessionId: string) => `buli.side.${sessionId}`;
const newTabId = () => Math.random().toString(36).slice(2, 10);

function load(sessionId: string): SideState {
  try {
    const s = JSON.parse(localStorage.getItem(stateKey(sessionId)) ?? "null") as SideState | null;
    if (s && Array.isArray(s.tabs)) {
      // Context used to be a tab here; it now lives in the session details.
      const tabs = s.tabs.filter((t) => SIDE_KINDS.some((k) => k.kind === t.kind));
      return { tabs, active: tabs.some((t) => t.id === s.active) ? s.active : (tabs[0]?.id ?? null) };
    }
  } catch {
    /* fall through */
  }
  return { tabs: [{ id: "changes", kind: "changes" }], active: "changes" };
}

/** Adds the tab a request asks for, or shows the one that already answers it. */
function apply(cur: SideState, o: SideOpen): SideState {
  const existing = SINGLE.includes(o.kind) ? cur.tabs.find((t) => t.kind === o.kind) : o.envId ? cur.tabs.find((t) => t.kind === o.kind && t.envId === o.envId) : undefined;
  if (existing) {
    // A tab that is already there is brought forward only when asked for: a replayed
    // terminal finding its URL again must not steal the focus.
    const show = SINGLE.includes(o.kind) ? o.focus !== false : o.focus === true;
    const tabs = o.url && show ? cur.tabs.map((t) => (t.id === existing.id ? { ...t, url: o.url } : t)) : cur.tabs;
    return { tabs, active: show ? existing.id : cur.active };
  }
  // A shell or a run started from an empty Terminal tab lands in that tab.
  if (o.kind === "terminal" && o.envId) {
    const empty = cur.tabs.find((t) => t.kind === "terminal" && !t.envId && t.id === cur.active) ?? cur.tabs.find((t) => t.kind === "terminal" && !t.envId);
    if (empty) return { tabs: cur.tabs.map((t) => (t.id === empty.id ? { ...t, envId: o.envId } : t)), active: o.focus === false ? cur.active : empty.id };
  }
  const tab: SideTab = { id: newTabId(), kind: o.kind, ...(o.url ? { url: o.url } : {}), ...(o.envId ? { envId: o.envId } : {}) };
  return { tabs: [...cur.tabs, tab], active: o.focus === false && cur.active ? cur.active : tab.id };
}

/**
 * The side panel of a Development session: tabs for its changes, an in-app browser, its files, its
 * terminals and the iOS simulator. "+" adds one; Run opens the app's console and its page. Tabs
 * stay mounted while hidden, so a terminal, a page or the simulator keep their state.
 */
export function SidePanel({ ws, family, width, onWidth, expanded, onExpand, onClose, onLocate, onOpenSession }: {
  ws: Session;
  family: Family;
  width?: number;
  onWidth: (w: number) => void;
  expanded: boolean;
  onExpand: (on: boolean) => void;
  onClose: () => void;
  /** Shows a file in the editor; absent when there is none. */
  onLocate?: (path: string) => void;
  onOpenSession: (id: string) => void;
}) {
  const { snap } = useStore();
  const [state, setState] = useState<SideState>(() => load(ws.id));
  /** The "+" menu, opened towards the side with room for it. */
  const [menu, setMenu] = useState<false | "left" | "right">(false);
  const [dragW, setDragW] = useState<number | null>(null);
  const menuEl = useRef<HTMLDivElement>(null);

  useEffect(() => localStorage.setItem(stateKey(ws.id), JSON.stringify(state)), [state, ws.id]);
  useEffect(() => onSideOpen(ws.id, (o) => setState((cur) => apply(cur, o))), [ws.id]);
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => !menuEl.current?.contains(e.target as Node) && setMenu(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setMenu(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", key);
    };
  }, [menu]);

  const add = (kind: SideKind) => {
    setMenu(false);
    setState((cur) => apply(cur, { kind }));
  };
  const close = (id: string) =>
    setState((cur) => {
      const i = cur.tabs.findIndex((t) => t.id === id);
      const tabs = cur.tabs.filter((t) => t.id !== id);
      const active = cur.active === id ? (tabs[Math.min(i, tabs.length - 1)]?.id ?? null) : cur.active;
      return { tabs, active };
    });
  const patchTab = (id: string, p: Partial<SideTab>) => setState((cur) => ({ ...cur, tabs: cur.tabs.map((t) => (t.id === id ? { ...t, ...p } : t)) }));

  const startResize = (e: React.PointerEvent) => {
    if (expanded) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width ?? SIDE_DEFAULT;
    let w = startW;
    document.body.classList.add("resizing");
    const move = (ev: PointerEvent) => {
      w = clampPanel(startW + (startX - ev.clientX), window.innerWidth);
      setDragW(w);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
      setDragW(null);
      onWidth(w);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const label = (t: SideTab) => {
    if (t.kind === "browser") return t.url ? hostOf(t.url) : "New tab";
    if (t.kind === "terminal") {
      const env = t.envId ? snap.envs.find((e) => e.id === t.envId) : undefined;
      return env ? env.label : t.envId ? "Terminal (ended)" : "Terminal";
    }
    return SIDE_KINDS.find((k) => k.kind === t.kind)!.label;
  };
  const live = (t: SideTab) => t.kind === "terminal" && !!t.envId && snap.envs.some((e) => e.id === t.envId);

  return (
    <aside className={clsx("side", expanded && "expanded")} aria-label="Side panel" style={expanded ? undefined : { width: dragW ?? width ?? SIDE_DEFAULT }}>
      {!expanded && <div className="side-resize" onPointerDown={startResize} role="separator" aria-orientation="vertical" aria-label="Resize the side panel" />}
      <div className="side-bar" data-tauri-drag-region>
        <div className="side-tabs" role="tablist" aria-label="Side panel tabs">
          {state.tabs.map((t) => {
            const Icon = SIDE_KINDS.find((k) => k.kind === t.kind)!.icon;
            return (
              <div key={t.id} className={clsx("side-tab", t.id === state.active && "on")}>
                <button role="tab" aria-selected={t.id === state.active} onClick={() => setState((cur) => ({ ...cur, active: t.id }))} onAuxClick={(e) => e.button === 1 && close(t.id)} title={t.kind === "browser" ? t.url : undefined}>
                  <Icon size={13} strokeWidth={1.75} />
                  <span className="side-tab-l">{label(t)}</span>
                  {live(t) && <span className="live-dot" />}
                </button>
                <button className="side-tab-x" onClick={() => close(t.id)} aria-label={`Close ${label(t)}`} title="Close tab">
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>
        <div className="pop-wrap" ref={menuEl}>
          <button
            className={clsx("icon-btn sm", menu && "on")}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu((m) => (m ? false : r.left + 260 > window.innerWidth ? "right" : "left"));
            }}
            aria-haspopup="menu"
            aria-expanded={!!menu}
            aria-label="Add a tab"
            title="Add a tab"
          >
            <Plus size={14} />
          </button>
          {menu && (
            <div className={clsx("menu side-menu", menu === "right" && "end")} role="menu">
              {SIDE_KINDS.map((k, i) => (
                <div key={k.kind}>
                  {i === SIDE_KINDS.length - 1 && <div className="menu-sep" />}
                  <button className="menu-item" role="menuitem" onClick={() => add(k.kind)}>
                    <k.icon size={14} strokeWidth={1.75} />
                    <span className="grow">{k.label}</span>
                    {k.keys && <kbd className="r">{k.keys}</kbd>}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
        <span className="spacer" />
        <button className="icon-btn sm" onClick={() => onExpand(!expanded)} aria-label={expanded ? "Restore the side panel" : "Maximize the side panel"} title={expanded ? "Restore" : "Maximize"}>
          {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
        <button className="icon-btn sm" onClick={onClose} aria-label="Close the side panel" title="Close the side panel">
          <PanelRightClose size={14} strokeWidth={1.75} />
        </button>
      </div>

      <div className="side-body">
        {state.tabs.length === 0 && (
          <div className="side-choose">
            {SIDE_KINDS.map((k) => (
              <button key={k.kind} onClick={() => add(k.kind)}>
                <k.icon size={15} strokeWidth={1.75} />
                <span className="grow">{k.label}</span>
                {k.keys && <kbd className="r">{k.keys}</kbd>}
              </button>
            ))}
          </div>
        )}
        {state.tabs.map((t) => (
          <div key={t.id} className={clsx("side-pane", t.kind)} role="tabpanel" aria-label={label(t)} hidden={t.id !== state.active}>
            {t.kind === "changes" && <ChangesView ws={ws} onLocate={onLocate} />}
            {t.kind === "terminal" && <TerminalTab ws={ws} family={family} envId={t.envId} />}
            {t.kind === "browser" && <BrowserView id={t.id} url={t.url} onNavigate={(url) => patchTab(t.id, { url })} />}
            {t.kind === "files" && <FilesView ws={ws} family={family} onLocate={onLocate} />}
            {t.kind === "simulator" && <SimulatorPanel ws={ws} active={t.id === state.active} onOpenSession={onOpenSession} embedded />}
          </div>
        ))}
      </div>
    </aside>
  );
}

const hostOf = (url: string) => {
  try {
    const u = new URL(url);
    return u.host + (u.pathname !== "/" ? u.pathname : "");
  } catch {
    return url;
  }
};
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;
/** `localhost:3000` → `http://localhost:3000`; anything without a scheme gets one. */
const normalize = (text: string) => {
  const t = text.trim();
  if (!t) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return t;
  if (/^\d+$/.test(t)) return `http://localhost:${t}`;
  return /^(localhost|127\.|\[::1\])/.test(t) ? `http://${t}` : `https://${t}`;
};

/**
 * The in-app browser: an address bar over the page. A local page waits until its server answers
 * (the dev server is often still starting). In the desktop app the page is a native web view laid
 * over this area, so every site shows (even those that refuse to be framed) and back / forward
 * follow its own history; in a plain browser (the dev setup, the tests) it is an iframe.
 */
function BrowserView({ id, url, onNavigate }: { id: string; url?: string; onNavigate: (url: string) => void }) {
  const { snap, act } = useStore();
  const native = isTauri();
  const [text, setText] = useState(url ?? "");
  /** What to load: bumped on every request, so asking for the same page again reloads it. */
  const [req, setReq] = useState<{ url: string; n: number } | null>(() => (url ? { url, n: 0 } : null));
  // The iframe has no history of its own we can read: back / forward follow the pages opened here.
  const [hist, setHist] = useState<{ list: string[]; i: number }>(() => ({ list: url ? [url] : [], i: url ? 0 : -1 }));
  const [reload, setReload] = useState(0);
  const [up, setUp] = useState<boolean | null>(null);
  /** The page the native view reports, so a change it made itself is not loaded again. */
  const seen = useRef(url);
  const input = useRef<HTMLInputElement>(null);
  const current = req?.url;

  const load = (u: string, record = true) => {
    setReq((r) => ({ url: u, n: (r?.n ?? 0) + 1 }));
    setText(u);
    if (record) setHist((h) => ({ list: [...h.list.slice(0, h.i + 1), u], i: h.i + 1 }));
    seen.current = u;
    onNavigate(u);
  };
  // A new page asked from outside (Run, "Open in browser").
  useEffect(() => {
    if (url && url !== seen.current) load(url);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  // Wait for a local server before loading it.
  useEffect(() => {
    setUp(null);
    if (!current) return;
    let u: URL;
    try {
      u = new URL(current);
    } catch {
      return;
    }
    if (!LOCAL.test(u.hostname)) return setUp(true);
    const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    let stop = false;
    let tries = 0;
    const probe = async () => {
      while (!stop) {
        const r = await rpc<{ up: boolean }>("run.probe", { port }).catch(() => ({ up: false }));
        if (stop) return;
        if (r.up) return setUp(true);
        setUp(false);
        if (++tries > 300) return;
        await new Promise((res) => setTimeout(res, 700));
      }
    };
    probe();
    return () => {
      stop = true;
    };
  }, [current, reload]);

  const go = (to: string) => {
    const u = normalize(to);
    if (u) load(u);
  };
  const step = (d: number) => {
    if (native) return invoke("browser_go", { label: viewLabel(id), delta: d });
    setHist((h) => {
      const i = Math.max(0, Math.min(h.list.length - 1, h.i + d));
      setReq((r) => ({ url: h.list[i], n: (r?.n ?? 0) + 1 }));
      setText(h.list[i]);
      seen.current = h.list[i];
      onNavigate(h.list[i]);
      return { ...h, i };
    });
  };
  // The native view moved on by itself (a link, a redirect, a single-page app route).
  const moved = (u: string) => {
    if (u === seen.current) return;
    seen.current = u;
    if (document.activeElement !== input.current) setText(u);
    onNavigate(u);
  };

  const servers = snap.envs.filter((e) => urlOfResource(e.resource));

  return (
    <div className="browser">
      <div className="br-bar">
        <button className="icon-btn sm" onClick={() => step(-1)} disabled={native ? !current : hist.i <= 0} aria-label="Back" title="Back">
          <ArrowLeft size={14} />
        </button>
        <button className="icon-btn sm" onClick={() => step(1)} disabled={native ? !current : hist.i >= hist.list.length - 1} aria-label="Forward" title="Forward">
          <ArrowRight size={14} />
        </button>
        <button className="icon-btn sm" onClick={() => (native && up ? invoke("browser_reload", { label: viewLabel(id) }) : setReload((n) => n + 1))} disabled={!current} aria-label="Reload" title="Reload">
          <RotateCw size={13} />
        </button>
        <input
          ref={input}
          className="br-url"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              go(text);
              input.current?.blur();
            } else if (e.key === "Escape") {
              setText(seen.current ?? "");
              input.current?.blur();
            }
          }}
          placeholder="Type a URL"
          aria-label="Address"
          spellCheck={false}
        />
        <button className="icon-btn sm" onClick={() => seen.current && act(rpc("files.open", { target: seen.current }))} disabled={!current} aria-label="Open in your browser" title="Open in your browser">
          <ArrowUpRight size={14} />
        </button>
      </div>
      {!current ? (
        <div className="br-start">
          {servers.length > 0 ? (
            <div className="br-servers" aria-label="Running servers">
              {servers.map((e) => {
                const u = urlOfResource(e.resource)!;
                return (
                  <button key={e.id} onClick={() => go(u)}>
                    <Globe size={14} strokeWidth={1.75} />
                    <span className="grow">
                      {e.label}
                      {e.sessionTitle && <span className="muted"> · {e.sessionTitle}</span>}
                    </span>
                    <span className="mono muted">:{new URL(u).port}</span>
                    <span className="br-go">
                      <Play size={12} />
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="muted">Type a URL, or run the app: its page opens here.</p>
          )}
        </div>
      ) : up === true ? (
        native ? (
          <NativePage key={id} label={viewLabel(id)} req={req!} onUrl={moved} />
        ) : (
          <iframe key={`${current}#${req!.n}#${reload}`} className="br-frame" src={current} title={`Page ${hostOf(current)}`} allow="clipboard-read; clipboard-write; fullscreen" />
        )
      ) : (
        <div className="br-start">
          <p className="br-wait">
            <LoaderCircle size={14} className="spin" /> Waiting for {hostOf(current)} to answer…
          </p>
          <button className="btn sm" onClick={() => setUp(true)}>
            Load anyway
          </button>
        </div>
      )}
    </div>
  );
}

const viewLabel = (tabId: string) => `browser-${tabId}`;
async function invoke<T>(cmd: string, args: Record<string, unknown>): Promise<T | undefined> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args).catch((e) => {
    console.warn(cmd, e);
    return undefined;
  });
}
/** Anything drawn over the page area (a menu, a dialog, the palette) hides the native view, which would cover it. */
const COVERS = ".menu, .overlay, .palette, [role='dialog'], .pop, .toast";
const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/**
 * The native web view of a Browser tab: created over this element and kept on it, every frame,
 * as the panel is resized or scrolled; hidden when the tab is not shown or something covers it;
 * closed with the tab.
 */
function NativePage({ label, req, onUrl }: { label: string; req: { url: string; n: number }; onUrl: (url: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const created = useRef(false);
  const last = useRef("");
  const urlCb = useRef(onUrl);
  urlCb.current = onUrl;

  // Create the view, or send it to the page asked for.
  useEffect(() => {
    const r = box.current?.getBoundingClientRect();
    invoke("browser_open", { label, url: req.url, x: r?.left ?? 0, y: r?.top ?? 0, width: r?.width ?? 1, height: r?.height ?? 1 }).then(() => {
      created.current = true;
      last.current = "";
    });
  }, [label, req.url, req.n]);

  // Follow the placeholder.
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const el = box.current;
      if (el && created.current) {
        const r = el.getBoundingClientRect();
        const covered = [...document.querySelectorAll(COVERS)].some((c) => !el.contains(c) && overlaps(c.getBoundingClientRect(), r));
        const visible = r.width > 0 && r.height > 0 && el.offsetParent !== null && document.visibilityState === "visible" && !covered;
        const key = visible ? `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}` : "hidden";
        if (key !== last.current) {
          last.current = key;
          invoke("browser_bounds", { label, x: r.left, y: r.top, width: r.width, height: r.height, visible });
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [label]);

  // Where the page went: on each load, and now and then for single-page apps.
  useEffect(() => {
    let off: (() => void) | undefined;
    let stop = false;
    import("@tauri-apps/api/event").then(({ listen }) =>
      listen<{ label: string; event: string; url?: string }>("browser", (e) => {
        if (e.payload.label === label && e.payload.url && e.payload.event !== "title") urlCb.current(e.payload.url);
      }).then((u) => (stop ? u() : (off = u))),
    );
    const poll = window.setInterval(async () => {
      if (!created.current || box.current?.offsetParent === null) return;
      const u = await invoke<string>("browser_url", { label });
      if (u) urlCb.current(u);
    }, 1000);
    return () => {
      stop = true;
      off?.();
      clearInterval(poll);
    };
  }, [label]);

  // Closed with the tab (or the panel).
  useEffect(() => () => void invoke("browser_close", { label }), [label]);

  return <div ref={box} className="br-native" aria-label="Page" />;
}

/** The files of the session's checkout, as a tree; a file opens in the editor, or with its default app when there is none. */
function FilesView({ ws, family, onLocate }: { ws: Session; family: Family; onLocate?: (path: string) => void }) {
  const checkoutId = ws.workspace === "worktree" ? ws.id : "main";
  const { act } = useStore();
  const treeQ = useQuery<{ paths: string[]; changes: FileChange[]; truncated?: boolean; root?: string }>("files.tree", { spaceId: family.id, checkoutId }, { live: false });
  const root = treeQ.data?.root;
  const openFile = (path: string) => {
    if (onLocate) onLocate(path);
    else if (root) act(rpc("files.open", { target: `${root}/${path}` }), `Opened ${path.split("/").pop()}`);
  };
  const openTitle = (path: string) => (onLocate ? `Open ${path} in the IDE` : `Open ${path} with its default app`);
  const tree = useMemo(() => buildTree(treeQ.data?.paths ?? []), [treeQ.data]);
  const changed = useMemo(() => new Map((treeQ.data?.changes ?? []).map((c) => [c.path, c.kind])), [treeQ.data]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const q = filter.trim().toLowerCase();
  const matches = q ? (treeQ.data?.paths ?? []).filter((p) => p.toLowerCase().includes(q)).slice(0, 300) : [];

  type Node = ReturnType<typeof buildTree>;
  const rows = (n: Node, depth: number): React.ReactNode[] =>
    n.children.flatMap((c) => {
      if (c.dir) {
        const on = open.has(c.path);
        return [
          <button
            key={c.path}
            className="fv-row dir"
            style={{ paddingLeft: 6 + depth * 14 }}
            aria-expanded={on}
            onClick={() =>
              setOpen((cur) => {
                const nx = new Set(cur);
                if (nx.has(c.path)) nx.delete(c.path);
                else nx.add(c.path);
                return nx;
              })
            }
          >
            <ChevronRight size={12} className={clsx("chev", on && "open")} />
            {on ? <FolderOpen size={13} strokeWidth={1.75} /> : <Folder size={13} strokeWidth={1.75} />}
            <span className="grow">{c.name}</span>
          </button>,
          ...(on ? rows(c, depth + 1) : []),
        ];
      }
      const k = changed.get(c.path);
      return [
        <button key={c.path} className="fv-row" style={{ paddingLeft: 24 + depth * 14 }} onClick={() => openFile(c.path)} title={openTitle(c.path)}>
          <span className="grow">{c.name}</span>
          {k && <span className={clsx("kind", k)} title={k} />}
        </button>,
      ];
    });

  return (
    <div className="files-view">
      <input className="rv-mr-filter fv-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter files…" aria-label="Filter files" />
      <div className="fv-list" aria-label="Files">
        {treeQ.error && <div className="panel-empty">{treeQ.error}</div>}
        {!treeQ.data && !treeQ.error && <div className="panel-empty">Loading…</div>}
        {q
          ? matches.map((p) => (
              <button key={p} className="fv-row" onClick={() => openFile(p)} title={openTitle(p)}>
                <span className="grow fv-path">
                  <bdi>{p}</bdi>
                </span>
              </button>
            ))
          : rows(tree, 0)}
        {treeQ.data?.truncated && <div className="panel-empty">Large repository: not every file is listed. Filter to find one.</div>}
      </div>
    </div>
  );
}
