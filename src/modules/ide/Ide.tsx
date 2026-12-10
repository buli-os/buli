import clsx from "clsx";
import type { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Circle, Copy, ExternalLink, File, FileCode2, FileJson, FileText, Folder, FolderGit2, FolderOpen, FolderSearch, GitBranch, Lock, MessageSquare, Search, X } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "../../api";
import { buildTree, type TreeNode } from "../../shared/fileTree";
import { useQuery, useStore } from "../../store";
import type { Excerpt, Family, FileChange } from "../../types";
import type { Checkout } from "./types";
import { createEditorState, type EditorHooks, hasHistory, redoIn, reloadText, undoIn } from "./codeEditor";
import { IdeChat } from "./IdeChat";
import { IdeSearch } from "./IdeSearch";

const ancestors = (p: string) => p.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"));

interface FileData {
  text?: string;
  added?: number[];
  deleted?: boolean;
  binary?: boolean;
  tooLarge?: boolean;
  size?: number;
  abs?: string | null;
  rev?: string;
  readOnly?: boolean;
}

/** An open file's editor state: kept while its tab is hidden, and while the IDE is closed. */
interface Buffer {
  state: EditorState;
  /** The text as last loaded from or saved to disk. */
  saved: Text;
  rev?: string;
  dirty: boolean;
  /** The file changed on disk while it had unsaved edits (or a save found it changed). */
  conflict?: boolean;
  /** Text being written right now: the reload it causes is not a change from elsewhere. */
  saving?: string;
  scroll?: number;
}

/** What each checkout had open, so closing the IDE or switching checkout loses no edit. */
interface Kept {
  tabs: string[];
  active?: string;
  preview: string | null;
  buffers: Map<string, Buffer>;
}
const kept = new Map<string, Kept>();
const unsavedIn = (b?: Map<string, Buffer>) => [...(b?.values() ?? [])].filter((x) => x.dirty).length;

interface SwitchCheck {
  current: string;
  dirty: number;
  sessions: string[];
  exists: boolean;
}
type Ask = { kind: "close"; paths: string[]; then: () => void } | ({ kind: "switch"; branch: string; unsaved: number } & SwitchCheck);

/** The last ⇧⌘K the IDE acted on: the IDE remounts, the request must not replay. */
let lastSearch = 0;

/** A light IDE over the real checkout: tree, tabs, an editor with VS Code's keys, reveal in Finder. */
export function Ide({ family, initialCheckout, target, search, onClose }: { family: Family; initialCheckout: string; target?: { path: string; line?: number; n: number }; /** Bumped by ⇧⌘K: opens Search in files. */ search?: number; onClose: () => void }) {
  const { act, toast } = useStore();
  const keyOf = (id: string) => `${family.id}:${id}`;
  const [coId, setCoId] = useState(initialCheckout);
  const checkoutsQ = useQuery<Checkout[]>("files.checkouts", { spaceId: family.id });
  const checkouts = checkoutsQ.data ?? [];
  const co = checkouts.find((c) => c.id === coId) ?? checkouts[0];
  const treeQ = useQuery<{ paths: string[]; changes: FileChange[]; root: string | null; truncated?: boolean }>(co ? "files.tree" : null, { spaceId: family.id, checkoutId: co?.id ?? "main" });
  const paths = treeQ.data?.paths ?? [];
  const changes = useMemo(() => new Map((treeQ.data?.changes ?? []).map((c) => [c.path, c])), [treeQ.data]);
  // Deleted files are not on disk any more but must stay reachable from Changes.
  const allPaths = useMemo(() => [...new Set([...paths, ...[...changes.values()].filter((c) => c.kind === "deleted").map((c) => c.path)])].sort(), [paths, changes]);
  const tree = useMemo(() => buildTree(allPaths), [allPaths]);
  const changedDirs = useMemo(() => new Set([...changes.keys()].flatMap(ancestors)), [changes]);

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [tabs, setTabs] = useState<string[]>(() => kept.get(keyOf(initialCheckout))?.tabs ?? []);
  const [active, setActive] = useState<string | undefined>(() => kept.get(keyOf(initialCheckout))?.active);
  const [filter, setFilter] = useState("");
  const [menu, setMenu] = useState<{ x: number; y: number; node: TreeNode } | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  // The chat on the right, and the code selected for its next message.
  const [chatOpen, setChatOpen] = useState(() => localStorage.getItem("buli.ide.chat") === "1");
  const [excerpts, setExcerpts] = useState<Excerpt[]>([]);
  const [chatFocus, setChatFocus] = useState(0);
  useEffect(() => localStorage.setItem("buli.ide.chat", chatOpen ? "1" : "0"), [chatOpen]);
  const addToChat = useCallback((e: Excerpt) => {
    setExcerpts((x) => (x.some((y) => y.path === e.path && y.from === e.from && y.to === e.to && y.text === e.text) ? x : [...x, e]));
    setChatOpen(true);
    setChatFocus((n) => n + 1);
  }, []);
  const listFiles = useCallback(() => Promise.resolve(paths), [paths]);

  // The preview tab (italic): a single click opens a file in it, replacing the previous one.
  // A double click, on the file or its tab, or an edit, keeps the tab open.
  const [preview, setPreview] = useState<string | null>(() => kept.get(keyOf(initialCheckout))?.preview ?? null);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const [searching, setSearching] = useState(false);
  /** Scroll the active file to a line (from Search in files). */
  const [jump, setJump] = useState<{ path: string; line: number; n: number }>();

  // ---- Editor buffers. Re-rendered through `tick` when a dirty or conflict flag flips.
  const buffers = useRef<Map<string, Buffer>>(kept.get(keyOf(initialCheckout))?.buffers ?? new Map());
  const [, setTick] = useState(0);
  const tick = useCallback(() => setTick((n) => n + 1), []);
  const [ask, setAsk] = useState<Ask | null>(null);
  // The latest of everything, for the unmount stash and the editor's callbacks.
  const latest = useRef({ coId, tabs, active, preview });
  latest.current = { coId, tabs, active, preview };
  const stash = () => {
    const l = latest.current;
    kept.set(keyOf(l.coId), { tabs: l.tabs, active: l.active, preview: l.preview, buffers: buffers.current });
  };
  useEffect(() => stash, []); // eslint-disable-line react-hooks/exhaustive-deps

  const saveIn = async (checkoutId: string, map: Map<string, Buffer>, path: string, force = false): Promise<boolean> => {
    const b = map.get(path);
    if (!b || (!b.dirty && !force)) return true;
    const doc = b.state.doc;
    const text = doc.toString();
    b.saving = text;
    try {
      const r = await rpc<{ rev?: string | null; conflict?: boolean }>("files.write", { spaceId: family.id, checkoutId, path, text, rev: b.rev, force });
      if (r.conflict) {
        b.conflict = true;
        tick();
        toast(`${path.split("/").pop()} changed on disk — reload it or overwrite it.`);
        return false;
      }
      b.rev = r.rev ?? undefined;
      b.saved = doc;
      b.dirty = !b.state.doc.eq(doc);
      b.conflict = false;
      tick();
      return true;
    } catch (e) {
      toast((e as Error).message);
      return false;
    } finally {
      b.saving = undefined;
    }
  };
  const save = (path: string, force = false) => (co ? saveIn(co.id, buffers.current, path, force) : Promise.resolve(false));
  const saveAll = async (paths: string[]) => {
    for (const p of paths) if (!(await save(p))) return false;
    return true;
  };

  const hooks = useRef<EditorHooks>(null as unknown as EditorHooks);
  hooks.current ??= {
    save: (p) => void hooksImpl.current.save(p),
    chat: (p, sel) => hooksImpl.current.chat(p, sel),
    update: (p, state, docChanged) => hooksImpl.current.update(p, state, docChanged),
  };
  const hooksImpl = useRef<EditorHooks>(hooks.current);
  hooksImpl.current = {
    save: (p) => void save(p),
    chat: (p, sel) => {
      if (sel) addToChat({ path: p, ...sel });
      else {
        setChatOpen(true);
        setChatFocus((n) => n + 1);
      }
    },
    update: (p, state, docChanged) => {
      const b = buffers.current.get(p);
      if (!b) return;
      b.state = state;
      if (!docChanged) return;
      const dirty = !state.doc.eq(b.saved);
      if (dirty !== b.dirty) {
        b.dirty = dirty;
        // Editing a preview tab keeps it, as in VS Code.
        if (dirty) setPreview((x) => (x === p ? null : x));
        tick();
      }
    },
  };

  /** A tab is gone. Its buffer stays while ⌘Z has something to undo in it, so reopening the file brings the history back. */
  const forget = (path: string) => {
    const b = buffers.current.get(path);
    if (b && (b.dirty || !hasHistory(b.state))) buffers.current.delete(path);
  };

  const open = (path: string, pin = false, line?: number) => {
    if (!tabs.includes(path)) {
      // The preview tab is replaced, unless it has unsaved edits.
      const replace = preview && tabs.includes(preview) && !buffers.current.get(preview)?.dirty ? preview : null;
      if (replace) forget(replace);
      setTabs(replace ? tabs.map((x) => (x === replace ? path : x)) : [...tabs, path]);
      setPreview(pin ? null : path);
    } else if (pin && preview === path) setPreview(null);
    setActive(path);
    if (line) setJump((j) => ({ path, line, n: (j?.n ?? 0) + 1 }));
  };
  useEffect(() => {
    if (search && search !== lastSearch) {
      lastSearch = search;
      setSearching(true);
    }
  }, [search]);

  // First level open by default once the tree arrives.
  useEffect(() => {
    if (tree.children.length && expanded.size === 0) setExpanded(new Set(tree.children.filter((c) => c.dir && ["src", "apps", "packages", "crates", "lib"].includes(c.name)).map((c) => c.path)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree]);

  // Reveal: unfold the tree down to the file, open it, scroll it into view.
  useEffect(() => {
    if (!target) return;
    setFilter("");
    setExpanded((e) => new Set([...e, ...ancestors(target.path)]));
    open(target.path, false, target.line);
    const t = setTimeout(() => treeRef.current?.querySelector(`[data-path="${CSS.escape(target.path)}"]`)?.scrollIntoView({ block: "center" }), 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.n, treeQ.data]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenu(null);
        setTabMenu(null);
      }
      // The editor handled it (⇧⌘K deletes a line there, ⌘L takes the selection).
      if (e.defaultPrevented || ask) return;
      // ⇧⌘F, as in VS Code, or ⇧⌘K: search in files.
      if (e.metaKey && !e.ctrlKey && e.shiftKey && ["k", "f"].includes(e.key.toLowerCase())) {
        e.preventDefault();
        setSearching(true);
      }
      if (e.metaKey && !e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "s" && active) {
        e.preventDefault();
        void save(active);
      }
      if (e.metaKey && !e.ctrlKey && e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveAll(tabs);
      }
      if (e.metaKey && !e.ctrlKey && e.key.toLowerCase() === "w" && active) {
        e.preventDefault();
        requestClose([active]);
      }
      // ⌘L with no code selected opens the chat (with a selection, the editor adds it first).
      if (e.metaKey && !e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "l" && !chatOpen) {
        e.preventDefault();
        setChatOpen(true);
        setChatFocus((n) => n + 1);
      }
    };
    const down = () => {
      setMenu(null);
      setTabMenu(null);
    };
    window.addEventListener("keydown", k);
    window.addEventListener("mousedown", down);
    return () => {
      window.removeEventListener("keydown", k);
      window.removeEventListener("mousedown", down);
    };
  });

  /** Close tabs, keeping `keep`; their edits are dropped. */
  const closeTabs = (gone: string[]) => {
    for (const p of gone) forget(p);
    if (preview && gone.includes(preview)) setPreview(null);
    setTabs((t) => {
      const next = t.filter((x) => !gone.includes(x));
      if (active && gone.includes(active)) {
        const i = t.indexOf(active);
        setActive(next[Math.min(i, next.length - 1)]);
      }
      return next;
    });
  };
  /** Close tabs, asking first when some have unsaved edits. */
  const requestClose = (paths: string[]) => {
    const unsaved = paths.filter((p) => buffers.current.get(p)?.dirty);
    if (!unsaved.length) return closeTabs(paths);
    setAsk({ kind: "close", paths: unsaved, then: () => closeTabs(paths) });
  };
  const toggle = (p: string) =>
    setExpanded((e) => {
      const n = new Set(e);
      n.has(p) ? n.delete(p) : n.add(p);
      return n;
    });

  /** Look at another checkout. What this one had open stays as it is, unsaved edits included. */
  const pickCheckout = (id: string) => {
    if (id === coId) return;
    stash();
    const k = kept.get(keyOf(id));
    buffers.current = k?.buffers ?? new Map();
    setCoId(id);
    setTabs(k?.tabs ?? []);
    setActive(k?.active);
    setPreview(k?.preview ?? null);
    setExpanded(new Set());
  };
  const unsavedFor = (id: string) => (id === coId ? unsavedIn(buffers.current) : unsavedIn(kept.get(keyOf(id))?.buffers));

  /** Put the main checkout on `branch`, warning first when that disturbs anything. */
  const checkOut = async (branch: string) => {
    const check = await act(rpc<SwitchCheck>("files.switchCheck", { spaceId: family.id, branch }));
    if (!check) return;
    const unsaved = unsavedFor("main");
    if (!check.dirty && !check.sessions.length && !unsaved) return doCheckOut(branch);
    setAsk({ kind: "switch", branch, unsaved, ...check });
  };
  const doCheckOut = async (branch: string, saveFirst = false) => {
    if (saveFirst) {
      const map = coId === "main" ? buffers.current : kept.get(keyOf("main"))?.buffers;
      for (const [p, b] of map ?? []) if (b.dirty && !(await saveIn("main", map!, p))) return;
    }
    const r = await act(rpc<{ branch: string }>("files.switch", { spaceId: family.id, branch }));
    if (!r) return;
    toast(`Main checkout switched to ${r.branch}`);
    checkoutsQ.reload();
    pickCheckout("main");
  };

  const q = filter.trim().toLowerCase();
  const matches = q ? allPaths.filter((p) => p.toLowerCase().includes(q)).slice(0, 300) : null;
  const root = treeQ.data?.root ?? null;
  const absOf = (p: string) => (root ? `${root}/${p}` : null);

  const menuAction = async (kind: "finder" | "copy" | "copyRel" | "editor") => {
    if (!menu) return;
    const p = menu.node.path;
    const abs = absOf(p);
    setMenu(null);
    if (kind === "copyRel") return navigator.clipboard.writeText(p).then(() => toast("Relative path copied"));
    if (!abs) return toast("This branch has no folder on disk — check it out as a worktree first.");
    if (kind === "finder") await act(rpc("files.reveal", { abs }), `Shown ${menu.node.name} in Finder`);
    if (kind === "editor") await act(rpc("files.open", { target: abs }), `Opened ${menu.node.name}`);
    if (kind === "copy") await navigator.clipboard.writeText(abs).then(() => toast("Path copied"));
  };

  const row = (n: TreeNode, depth: number, flat?: boolean) => {
    const ch = n.dir ? undefined : changes.get(n.path);
    const isOpen = expanded.has(n.path);
    return (
      <button
        key={n.path}
        data-path={n.path}
        className={clsx("tr-row", active === n.path && "on", ch && `ch-${ch.kind}`, n.dir && changedDirs.has(n.path) && "ch-dir")}
        style={{ paddingLeft: 8 + depth * 12 }}
        onClick={() => (n.dir ? toggle(n.path) : open(n.path))}
        onDoubleClick={() => !n.dir && open(n.path, true)}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, node: n });
        }}
        title={n.path}
      >
        {flat ? null : n.dir ? <ChevronRight size={12} className={clsx("chev", isOpen && "open")} /> : <span style={{ width: 12 }} />}
        <FileIcon name={n.name} dir={n.dir} open={isOpen} />
        <span className="tr-name">{n.name}</span>
        {flat && <span className="tr-dir">{n.path.split("/").slice(0, -1).join("/")}</span>}
        {ch && <span className="tr-badge">{ch.kind === "added" ? "A" : ch.kind === "deleted" ? "D" : "M"}</span>}
      </button>
    );
  };
  const renderNode = (n: TreeNode, depth: number): React.ReactNode => (
    <Fragment key={n.path}>
      {row(n, depth)}
      {n.dir && expanded.has(n.path) && n.children.map((c) => renderNode(c, depth + 1))}
    </Fragment>
  );

  return (
    <section className="ide" aria-label="IDE">
      <aside className="ide-tree">
        <div className="ide-tree-head" data-tauri-drag-region>
          <FolderGit2 size={14} strokeWidth={1.75} />
          <span className="ide-repo">{family.repo ?? family.name}</span>
          <span className="spacer" />
          <button className="icon-btn sm" title="Close IDE  ⌘E" aria-label="Close IDE" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        {co && <CheckoutPicker checkouts={checkouts} current={co} unsaved={unsavedFor} onPick={pickCheckout} onCheckOut={checkOut} />}
        <label className="ide-filter">
          <Search size={13} />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Go to file" aria-label="Go to file" />
        </label>
        <div className="ide-tree-body" ref={treeRef}>
          {treeQ.error && <div className="panel-empty">{treeQ.error}</div>}
          {treeQ.loading && <div className="panel-empty">Reading files…</div>}
          {matches ? matches.map((p) => row({ name: p.split("/").pop()!, path: p, dir: false, children: [] }, 0, true)) : tree.children.map((c) => renderNode(c, 0))}
          {matches?.length === 0 && <div className="panel-empty">No file matches “{filter}”.</div>}
          {treeQ.data?.truncated && <div className="panel-empty">Showing the first 20,000 files.</div>}
        </div>
      </aside>

      <div className="ide-editor">
        {tabs.length > 0 && (
          <div className="ide-tabs" role="tablist">
            {tabs.map((t) => {
              const name = t.split("/").pop()!;
              const ch = changes.get(t);
              const dirty = !!buffers.current.get(t)?.dirty;
              return (
                <div
                  key={t}
                  role="tab"
                  aria-selected={t === active}
                  className={clsx("ide-tab", t === active && "on", t === preview && "preview", ch && `ch-${ch.kind}`, dirty && "dirty")}
                  onClick={() => setActive(t)}
                  onDoubleClick={() => t === preview && setPreview(null)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setTabMenu({ x: e.clientX, y: e.clientY, path: t });
                  }}
                  title={t === preview ? `${t} — preview: double-click to keep it open` : dirty ? `${t} — unsaved` : t}
                >
                  <FileIcon name={name} />
                  <span>{name}</span>
                  <button
                    className="ide-tab-x"
                    aria-label={`Close ${name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      requestClose([t]);
                    }}
                  >
                    {dirty ? <Circle size={8} fill="currentColor" className="dot" /> : null}
                    <X size={11} className="x" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {active && co ? (
          <CodeView
            key={`${co.id}:${active}`}
            spaceId={family.id}
            checkout={co}
            path={active}
            change={changes.get(active)}
            line={jump?.path === active ? jump : undefined}
            buffers={buffers.current}
            hooks={hooks.current}
            onTick={tick}
            onSave={(force) => save(active, force)}
            onCheckOut={() => checkOut(co.branch)}
            onReveal={(abs) => act(rpc("files.reveal", { abs }), "Shown in Finder")}
            onAddToChat={addToChat}
          />
        ) : (
          <div className="ide-empty">
            <FileCode2 size={20} strokeWidth={1.5} />
            <b>No file open</b>
            Pick a file in the tree, or type to search.
            <span className="ide-keys">
              <kbd>⇧⌘F</kbd> searches names and contents · <kbd>⌘S</kbd> saves · <kbd>⌘W</kbd> closes a tab · <kbd>⌘L</kbd> asks Claude about a selection
            </span>
          </div>
        )}
        {!chatOpen && (
          <button className="ide-chat-btn" onClick={() => setChatOpen(true)} title="Chat about the code  ⌘L" aria-label="Open chat">
            <MessageSquare size={13} strokeWidth={1.75} />
            Chat
          </button>
        )}
      </div>

      {chatOpen && co && (
        <IdeChat
          family={family}
          checkout={co}
          excerpts={excerpts}
          onRemoveExcerpt={(i) => setExcerpts((x) => x.filter((_, j) => j !== i))}
          onSent={() => setExcerpts([])}
          focus={chatFocus}
          files={listFiles}
          onClose={() => setChatOpen(false)}
        />
      )}

      {tabMenu && (
        <TabMenu
          at={tabMenu}
          abs={absOf(tabMenu.path)}
          onClose={(which) => {
            const p = tabMenu.path;
            const i = tabs.indexOf(p);
            setTabMenu(null);
            const keep = which === "this" ? tabs.filter((x) => x !== p) : which === "others" ? [p] : which === "right" ? tabs.slice(0, i + 1) : [];
            requestClose(tabs.filter((x) => !keep.includes(x)));
          }}
          onCopy={(kind) => {
            const p = tabMenu.path;
            setTabMenu(null);
            if (kind === "rel") return navigator.clipboard.writeText(p).then(() => toast("Relative path copied"));
            const abs = absOf(p);
            if (abs) navigator.clipboard.writeText(abs).then(() => toast("Path copied"));
          }}
          onFinder={() => {
            const abs = absOf(tabMenu.path);
            setTabMenu(null);
            if (abs) act(rpc("files.reveal", { abs }), "Shown in Finder");
          }}
          canRight={tabs.indexOf(tabMenu.path) < tabs.length - 1}
          canOthers={tabs.length > 1}
        />
      )}

      {searching && co && (
        <IdeSearch
          spaceId={family.id}
          checkoutId={co.id}
          where={`${co.branch} · ${co.kind === "branch" ? "read from git" : co.path}`}
          paths={paths}
          onOpen={(p, line) => {
            setExpanded((e) => new Set([...e, ...ancestors(p)]));
            open(p, false, line);
          }}
          onClose={() => setSearching(false)}
        />
      )}

      {menu && (
        <div className="menu ctx-menu" role="menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
          <button className="menu-item" role="menuitem" onClick={() => menuAction("finder")}>
            <FolderSearch size={14} strokeWidth={1.75} /> Open in Finder
          </button>
          {!menu.node.dir && (
            <button className="menu-item" role="menuitem" onClick={() => menuAction("editor")}>
              <ExternalLink size={14} strokeWidth={1.75} /> Open in default editor
            </button>
          )}
          <div className="menu-sep" />
          <button className="menu-item" role="menuitem" onClick={() => menuAction("copy")}>
            <Copy size={14} strokeWidth={1.75} /> Copy path
          </button>
          <button className="menu-item" role="menuitem" onClick={() => menuAction("copyRel")}>
            <Copy size={14} strokeWidth={1.75} /> Copy relative path
          </button>
        </div>
      )}

      {ask?.kind === "close" && (
        <div className="confirm" onMouseDown={() => setAsk(null)}>
          <div className="confirm-box" role="alertdialog" aria-label="Unsaved changes" onMouseDown={(e) => e.stopPropagation()}>
            <h3>{ask.paths.length === 1 ? `Save changes to ${ask.paths[0].split("/").pop()}?` : `Save changes to ${ask.paths.length} files?`}</h3>
            <p>Your changes are lost if you don't save them.</p>
            {ask.paths.length > 1 && (
              <ul className="ide-ask-list">
                {ask.paths.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            )}
            <div className="confirm-foot">
              <button className="btn sm" onClick={() => setAsk(null)}>
                Cancel
              </button>
              <button
                className="btn sm"
                onClick={() => {
                  const a = ask;
                  setAsk(null);
                  a.then();
                }}
              >
                Don't save
              </button>
              <button
                className="btn sm primary"
                autoFocus
                onClick={async () => {
                  const a = ask;
                  setAsk(null);
                  if (await saveAll(a.paths)) a.then();
                }}
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {ask?.kind === "switch" && (
        <div className="confirm" onMouseDown={() => setAsk(null)}>
          <div className="confirm-box" role="alertdialog" aria-label="Switch branch" onMouseDown={(e) => e.stopPropagation()}>
            <h3>
              Switch the main checkout to <code>{ask.branch}</code>?
            </h3>
            <p>
              It is on <code>{ask.current}</code> now. Before you switch:
            </p>
            <ul className="ide-warn">
              {ask.unsaved > 0 && (
                <li>
                  <AlertTriangle size={14} />
                  <span>
                    {ask.unsaved === 1 ? "1 file has" : `${ask.unsaved} files have`} unsaved edits in the editor. Save them first, or they will conflict with what <code>{ask.branch}</code> has.
                  </span>
                </li>
              )}
              {ask.dirty > 0 && (
                <li>
                  <AlertTriangle size={14} />
                  <span>
                    {ask.dirty === 1 ? "1 uncommitted file" : `${ask.dirty} uncommitted files`} in the main checkout. Git carries them over when it can, and refuses the switch otherwise.
                  </span>
                </li>
              )}
              {ask.sessions.length > 0 && (
                <li>
                  <AlertTriangle size={14} />
                  <span>
                    {ask.sessions.length === 1 ? "A session works" : `${ask.sessions.length} sessions work`} on the current branch and will continue on <code>{ask.branch}</code>: {ask.sessions.map((s) => `“${s}”`).join(", ")}.
                  </span>
                </li>
              )}
            </ul>
            <div className="confirm-foot">
              <button className="btn sm" onClick={() => setAsk(null)}>
                Cancel
              </button>
              <button
                className={clsx("btn sm", !ask.unsaved && "primary")}
                onClick={() => {
                  const a = ask;
                  setAsk(null);
                  void doCheckOut(a.branch);
                }}
              >
                Switch anyway
              </button>
              {ask.unsaved > 0 && (
                <button
                  className="btn sm primary"
                  autoFocus
                  onClick={() => {
                    const a = ask;
                    setAsk(null);
                    void doCheckOut(a.branch, true);
                  }}
                >
                  Save and switch
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function CodeView({ spaceId, checkout, path, change, line, buffers, hooks, onTick, onSave, onCheckOut, onReveal, onAddToChat }: {
  spaceId: string;
  checkout: Checkout;
  path: string;
  change?: FileChange;
  line?: { line: number; n: number };
  buffers: Map<string, Buffer>;
  hooks: EditorHooks;
  onTick: () => void;
  onSave: (force?: boolean) => Promise<boolean>;
  onCheckOut: () => void;
  onReveal: (abs: string) => void;
  onAddToChat: (e: Excerpt) => void;
}) {
  const q = useQuery<FileData>("files.read", { spaceId, checkoutId: checkout.id, path });
  const d = q.data;
  const wrap = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const [ready, setReady] = useState(false);
  // The selection in the code, with where to show "Add to Chat".
  const [pick, setPick] = useState<(Excerpt & { x: number; y: number }) | null>(null);

  /** Make the buffer match what is on disk now, unless it has edits of its own. */
  const sync = (b: Buffer, v: EditorView, data: FileData) => {
    if (data.text == null || !data.rev || data.rev === b.rev) return;
    if (data.text === b.saving) return void (b.rev = data.rev);
    if (data.text === v.state.doc.toString()) {
      Object.assign(b, { rev: data.rev, saved: v.state.doc, dirty: false, conflict: false });
    } else if (!b.dirty) {
      reloadText(v, data.text, data.added ?? []);
      Object.assign(b, { rev: data.rev, saved: v.state.doc, dirty: false, conflict: false });
    } else b.conflict = true;
    onTick();
  };

  useEffect(() => {
    if (d?.text == null || !host.current) return;
    let b = buffers.get(path);
    if (!b) {
      const state = createEditorState({ path, text: d.text, readOnly: !!d.readOnly, added: d.added ?? [], hooks });
      b = { state, saved: state.doc, rev: d.rev, dirty: false };
      buffers.set(path, b);
    }
    if (!view.current) {
      const v = new EditorView({ state: b.state, parent: host.current });
      view.current = v;
      if (b.scroll) requestAnimationFrame(() => (v.scrollDOM.scrollTop = b!.scroll!));
      v.scrollDOM.addEventListener("scroll", () => setPick(null));
      // Typing and ⌘Z go to the file just shown, unless a field (search, chat) is being typed in.
      if (!document.activeElement?.closest("input, textarea, [contenteditable], [role=dialog], [role=alertdialog]")) v.focus();
      setReady(true);
    }
    sync(b, view.current, d);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d]);

  useEffect(
    () => () => {
      const v = view.current;
      if (!v) return;
      const b = buffers.get(path);
      if (b) {
        b.state = v.state;
        b.scroll = v.scrollDOM.scrollTop;
      }
      v.destroy();
      view.current = null;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // ⌘Z / ⇧⌘Z while the focus is on a tab, the tree or nothing still undo in the file shown.
  // In the desktop app they come from the Edit menu ("buli:edit"), which takes the key first.
  useEffect(() => {
    const edit = (kind: "undo" | "redo") => {
      const v = view.current;
      if (!v || document.querySelector("[role=dialog], [role=alertdialog]")) return false;
      (kind === "undo" ? undoIn : redoIn)(v);
      v.focus();
      return true;
    };
    const k = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();
      const kind = key === "z" ? (e.shiftKey ? "redo" : "undo") : key === "y" && !e.shiftKey ? "redo" : null;
      if (!kind || (e.target as Element | null)?.closest?.("input, textarea, [contenteditable]")) return;
      if (edit(kind)) e.preventDefault();
    };
    const menu = (e: CustomEvent<"undo" | "redo">) => void edit(e.detail);
    window.addEventListener("keydown", k);
    window.addEventListener("buli:edit", menu);
    return () => {
      window.removeEventListener("keydown", k);
      window.removeEventListener("buli:edit", menu);
    };
  }, []);

  // A line asked for by Search in files or a review: centred, the cursor on it, flashed.
  useEffect(() => {
    const v = view.current;
    if (!line || !v) return;
    const ln = v.state.doc.line(Math.max(1, Math.min(line.line, v.state.doc.lines)));
    v.dispatch({ selection: { anchor: ln.from }, effects: EditorView.scrollIntoView(ln.from, { y: "center" }) });
    v.focus();
    requestAnimationFrame(() => {
      const el = (v.domAtPos(ln.from).node as Node);
      const lineEl = (el instanceof Element ? el : el.parentElement)?.closest<HTMLElement>(".cm-line");
      if (!lineEl) return;
      lineEl.classList.remove("flash");
      void lineEl.offsetWidth;
      lineEl.classList.add("flash");
    });
  }, [line?.n, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  const readSelection = () => {
    const v = view.current;
    if (!v) return;
    const r = v.state.selection.main;
    const text = v.state.sliceDoc(r.from, r.to);
    if (r.empty || !text.trim()) return setPick(null);
    const from = v.state.doc.lineAt(r.from).number;
    const to = v.state.doc.lineAt(r.to > r.from && v.state.doc.lineAt(r.to).from === r.to ? r.to - 1 : r.to).number;
    const c = v.coordsAtPos(r.from);
    const box = wrap.current!.getBoundingClientRect();
    if (!c) return setPick(null);
    setPick({ path, from, to, text, x: Math.max(8, Math.min(c.left - box.left, box.width - 150)), y: Math.max(40, c.top - box.top - 34) });
  };
  const add = () => {
    if (!pick) return;
    onAddToChat({ path: pick.path, from: pick.from, to: pick.to, text: pick.text });
    const v = view.current;
    if (v) v.dispatch({ selection: { anchor: v.state.selection.main.head } });
    setPick(null);
  };

  const b = buffers.get(path);
  const readOnly = !!d?.readOnly;
  return (
    <div className="code-wrap" ref={wrap}>
      <div className="code-crumbs">
        {path.split("/").map((seg, i, a) => (
          <Fragment key={i}>
            {i > 0 && <span className="crumb-sep">/</span>}
            <span className={i === a.length - 1 ? "cur" : ""}>{seg}</span>
          </Fragment>
        ))}
        <span className="spacer" />
        {change && (
          <span className="code-diff">
            {change.kind === "deleted" ? "Deleted in this branch" : change.kind === "added" ? "New file" : "Modified"} · <span className="add">+{change.add}</span> <span className="del">−{change.del}</span>
          </span>
        )}
        {d?.text != null && readOnly && (
          <span className="code-ro" title={checkout.kind === "branch" ? `${checkout.branch} has no folder on disk: it is read from git` : undefined}>
            <Lock size={11} strokeWidth={2} /> Read-only
          </span>
        )}
        {d?.text != null && readOnly && checkout.kind === "branch" && (
          <button className="btn xs" onClick={onCheckOut} title={`Switch the main checkout to ${checkout.branch} to edit it`}>
            Check out to edit
          </button>
        )}
        {d?.abs && (
          <button className="icon-btn sm" title="Open in Finder" aria-label="Open in Finder" onClick={() => onReveal(d.abs!)}>
            <FolderSearch size={13} strokeWidth={1.75} />
          </button>
        )}
      </div>
      {b?.conflict && (
        <div className="code-conflict" role="alert">
          <AlertTriangle size={14} />
          <span>This file changed on disk while you were editing it.</span>
          <span className="spacer" />
          <button
            className="btn xs"
            onClick={async () => {
              const fresh = await rpc<FileData>("files.read", { spaceId, checkoutId: checkout.id, path }).catch(() => null);
              const v = view.current;
              if (!fresh || fresh.text == null || !v) return;
              reloadText(v, fresh.text, fresh.added ?? []);
              Object.assign(b, { rev: fresh.rev, saved: v.state.doc, dirty: false, conflict: false });
              onTick();
            }}
          >
            Reload from disk
          </button>
          <button className="btn xs" onClick={() => onSave(true)}>
            Overwrite with mine
          </button>
        </div>
      )}
      {q.error && <div className="panel-empty">{q.error}</div>}
      {d?.binary && <div className="panel-empty">Binary file ({Math.round((d.size ?? 0) / 1024)} kB) — not shown.</div>}
      {d?.tooLarge && <div className="panel-empty">File too large to display ({Math.round((d.size ?? 0) / 1024)} kB).</div>}
      <div className={clsx("code-editor", d?.deleted && "deleted")} ref={host} hidden={d?.text == null} onMouseUp={() => setTimeout(readSelection, 0)} onKeyUp={() => readSelection()} />
      {pick && (
        <button className="add-chat" style={{ left: pick.x, top: pick.y }} onMouseDown={(e) => e.preventDefault()} onClick={add}>
          Add to Chat <kbd>⌘L</kbd>
        </button>
      )}
    </div>
  );
}

/** Right-click on a tab. */
function TabMenu({ at, abs, onClose, onCopy, onFinder, canRight, canOthers }: {
  at: { x: number; y: number };
  abs: string | null;
  onClose: (which: "this" | "others" | "right" | "all") => void;
  onCopy: (kind: "abs" | "rel") => void;
  onFinder: () => void;
  canRight: boolean;
  canOthers: boolean;
}) {
  return (
    <div className="menu ctx-menu tab-menu" role="menu" style={{ left: at.x, top: at.y }} onMouseDown={(e) => e.stopPropagation()}>
      <button className="menu-item" role="menuitem" onClick={() => onClose("this")}>
        Close <span className="r">⌘W</span>
      </button>
      <button className="menu-item" role="menuitem" onClick={() => onClose("others")} disabled={!canOthers}>
        Close Others
      </button>
      <button className="menu-item" role="menuitem" onClick={() => onClose("right")} disabled={!canRight}>
        Close to the Right
      </button>
      <button className="menu-item" role="menuitem" onClick={() => onClose("all")}>
        Close All
      </button>
      <div className="menu-sep" />
      <button className="menu-item" role="menuitem" onClick={() => onCopy("abs")} disabled={!abs}>
        Copy Path
      </button>
      <button className="menu-item" role="menuitem" onClick={() => onCopy("rel")}>
        Copy Relative Path
      </button>
      <div className="menu-sep" />
      <button className="menu-item" role="menuitem" onClick={onFinder} disabled={!abs}>
        Open in Finder
      </button>
    </div>
  );
}

function FileIcon({ name, dir, open }: { name: string; dir?: boolean; open?: boolean }) {
  if (dir) return open ? <FolderOpen size={14} strokeWidth={1.75} className="fi dir" /> : <Folder size={14} strokeWidth={1.75} className="fi dir" />;
  const ext = name.split(".").pop();
  if (ext === "json") return <FileJson size={14} strokeWidth={1.75} className="fi" />;
  if (ext === "md") return <FileText size={14} strokeWidth={1.75} className="fi" />;
  if (["ts", "tsx", "js", "jsx", "rs", "css", "swift", "py", "go"].includes(ext ?? "")) return <FileCode2 size={14} strokeWidth={1.75} className={clsx("fi", ext)} />;
  return <File size={14} strokeWidth={1.75} className="fi" />;
}

/* ---------- Checkout picker: main, worktrees, branches ---------- */

function CheckoutPicker({ checkouts, current, unsaved, onPick, onCheckOut }: { checkouts: Checkout[]; current: Checkout; unsaved: (id: string) => number; onPick: (id: string) => void; onCheckOut: (branch: string) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return setQ("");
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);

  const groups: { label: string; kind: Checkout["kind"] }[] = [
    { label: "Main checkout", kind: "main" },
    { label: "Worktrees", kind: "worktree" },
    { label: "Branches", kind: "branch" },
  ];
  const Icon = ({ k }: { k: Checkout["kind"] }) => (k === "worktree" ? <FolderGit2 size={13} strokeWidth={1.75} /> : <GitBranch size={13} strokeWidth={1.75} />);
  const needle = q.trim().toLowerCase();
  const shown = needle ? checkouts.filter((c) => `${c.branch} ${c.session ?? ""} ${c.path}`.toLowerCase().includes(needle)) : checkouts;
  const pick = (id: string) => {
    onPick(id);
    setOpen(false);
  };

  return (
    <div className="co" ref={ref} onMouseDown={(e) => e.stopPropagation()}>
      <button className={clsx("co-btn", open && "open")} onClick={() => setOpen((o) => !o)} title={`${current.path} · ${current.branch}`} aria-label="Choose checkout" aria-haspopup="menu">
        <Icon k={current.kind} />
        <span className="co-branch">{current.branch}</span>
        <span className="co-path">{current.kind === "branch" ? "read-only" : current.path}</span>
        <ChevronDown size={12} className="co-chev" />
      </button>
      {open && (
        <div className="menu co-menu" role="menu">
          <input
            className="co-filter"
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Switch to a worktree or branch…"
            aria-label="Filter checkouts"
            onKeyDown={(e) => {
              if (e.key === "Escape") setOpen(false);
              if (e.key === "Enter" && shown[0]) pick(shown[0].id);
            }}
          />
          {groups.map((g) => {
            const items = shown.filter((c) => c.kind === g.kind);
            if (!items.length) return null;
            return (
              <div key={g.kind}>
                <div className="menu-label">{g.label}</div>
                {items.map((c) => {
                  const n = unsaved(c.id);
                  return (
                    <div key={c.id} className="co-row">
                      <button role="menuitemradio" aria-checked={c.id === current.id} className={clsx("menu-item co-item", c.id === current.id && "cur")} onClick={() => pick(c.id)}>
                        <Icon k={c.kind} />
                        <span className="co-text">
                          <span className="co-b">{c.branch}</span>
                          <span className="co-s">{c.session ? `${c.session} · ${c.path}` : c.kind === "branch" ? "No worktree — read from git" : c.path}</span>
                        </span>
                        <span className="r">
                          {n > 0 && <span className="co-unsaved" title={`${n} unsaved`}>{n}</span>}
                          {c.id === current.id && <Check size={13} />}
                        </span>
                      </button>
                      {c.kind === "branch" && (
                        <button
                          className="co-switch"
                          title={`Switch the main checkout to ${c.branch}`}
                          aria-label={`Check out ${c.branch}`}
                          onClick={() => {
                            setOpen(false);
                            onCheckOut(c.branch);
                          }}
                        >
                          Check out
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
          {!shown.length && <div className="panel-empty">Nothing matches “{q}”.</div>}
        </div>
      )}
    </div>
  );
}
