import clsx from "clsx";
import { Check, ChevronLeft, ChevronRight, CircleAlert, Wrench, Folder, FolderOpen, FolderTree, List, LoaderCircle, MessageSquareCode, Plus, Sparkles, Trash2, X } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "../api";
import { useQuery, useStore } from "../store";
import type { Attachment, DiffLine, FileChange, Review, ReviewAnchor, Session, SessionOptions } from "../types";
import { Composer } from "./Composer";
import { highlight, type Mark } from "../shared/highlight";
import { emptyFind, FindBar, findRegex, matchesIn, type FindQuery } from "./FindBar";
import { ChatBody, ChatComposer } from "./SideChat";

/** A diff line with both line numbers: `o` in the base version, `n` in the session's version. */
interface Row {
  k: DiffLine["k"];
  s: string;
  o?: number;
  n?: number;
}

/** A finding of the AI code review, shown on its line in the manual review. */
type Finding = Review["findings"][number];
const levelLabel: Record<Finding["severity"], string> = { high: "High", medium: "Medium", low: "Low" };
/** The message that sends a finding back to the session (as the AI Code review's Fix button does). */
export const fixText = (f: Finding) => `Fix this review finding: ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}`;

type Send = (text: string, options?: SessionOptions, attachments?: Attachment[], whenBusy?: "interrupt" | "queue") => void;

/** The daemon only numbers the new side: the old side is counted from the hunk headers. */
function withOldNumbers(lines: DiffLine[]): Row[] {
  let o = 0;
  let n = 0;
  const out: Row[] = [];
  for (const l of lines) {
    if (l.k === "h") {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l.s);
      if (m) [o, n] = [Number(m[1]), Number(m[2])];
      out.push({ k: l.k, s: l.s });
    } else if (l.k === "a") {
      n = l.n ?? n;
      out.push({ k: l.k, s: l.s, n: n++ });
    } else if (l.k === "d") {
      out.push({ k: l.k, s: l.s, o: o++ });
    } else {
      n = l.n ?? n;
      out.push({ k: l.k, s: l.s, o: o++, n: n++ });
    }
  }
  return out;
}

/** What a selection of rows is about: new-file numbers, unless only removed lines are selected. */
function anchorOf(path: string, rows: Row[], lo: number, hi: number): ReviewAnchor | null {
  const sel = rows.slice(lo, hi + 1).filter((r) => r.k !== "h");
  if (!sel.length) return null;
  const onlyDeleted = sel.every((r) => r.k === "d");
  const nums = onlyDeleted ? sel.map((r) => r.o!) : sel.filter((r) => r.k !== "d").map((r) => r.n!);
  return {
    path,
    side: onlyDeleted ? "old" : "new",
    from: Math.min(...nums),
    to: Math.max(...nums),
    text: sel.map((r) => (r.k === "a" ? "+" : r.k === "d" ? "-" : " ") + r.s).join("\n"),
  };
}

const lineOn = (r: Row, side: "old" | "new") => (side === "new" ? (r.k === "d" ? undefined : r.n) : r.k === "d" || r.k === "" ? r.o : undefined);
const rangeLabel = (a: { from: number; to: number }) => (a.from === a.to ? `Line ${a.from}` : `Lines ${a.from}–${a.to}`);
const viewedKey = (id: string) => `buli.review.viewed.${id}`;
const modeKey = "buli.review.fileMode";
const VIEWED_EVENT = "buli-review-viewed";

/** Files marked "Viewed", per session, kept in the browser and shared by every view of it. */
function useViewed(sessionId: string) {
  const read = () => {
    try {
      return new Set<string>(JSON.parse(localStorage.getItem(viewedKey(sessionId)) ?? "[]"));
    } catch {
      return new Set<string>();
    }
  };
  const [viewed, setViewed] = useState(read);
  useEffect(() => {
    const sync = (e: Event) => (e as CustomEvent).detail === sessionId && setViewed(read());
    window.addEventListener(VIEWED_EVENT, sync);
    return () => window.removeEventListener(VIEWED_EVENT, sync);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);
  const set = (paths: string | string[], on: boolean) => {
    const next = read();
    for (const path of typeof paths === "string" ? [paths] : paths) {
      if (on) next.add(path);
      else next.delete(path);
    }
    localStorage.setItem(viewedKey(sessionId), JSON.stringify([...next]));
    window.dispatchEvent(new CustomEvent(VIEWED_EVENT, { detail: sessionId }));
  };
  return [viewed, set] as const;
}

/** The Review section's entry point: where the review stands, and the button that opens it. */
export function ManualReviewCard({ ws, onOpen }: { ws: Session; onOpen: (path?: string) => void }) {
  const { snap } = useStore();
  const changesQ = useQuery<FileChange[]>("git.changes", { sessionId: ws.id });
  const files = changesQ.data ?? [];
  const [viewed] = useViewed(ws.id);
  const chats = (snap.reviewChats ?? []).filter((c) => c.reviewOf === ws.id);
  const seen = files.filter((f) => viewed.has(f.path)).length;
  if (changesQ.error) return <p className="rv-why">{changesQ.error}</p>;
  if (!changesQ.data) return <p className="rv-why">Loading the changes…</p>;
  return (
    <div className="rv-mr-card-sum">
      <p className="rv-why">Read the changes file by file, like a pull request. Select lines to ask Claude about them or request a change: each question stays in its own block.</p>
      <div className="rv-mr-sum">
        <div className="rv-mr-sum-stats">
          <span>
            <b>{files.length}</b> file{files.length === 1 ? "" : "s"} changed
          </span>
          <span>
            <b>{seen}</b> viewed
          </span>
          <span>
            <b>{chats.length}</b> Ask AI block{chats.length === 1 ? "" : "s"}
          </span>
        </div>
        <div className="rv-mr-bar" aria-hidden>
          <span style={{ width: files.length ? `${(seen / files.length) * 100}%` : 0 }} />
        </div>
        <button className="btn primary" onClick={() => onOpen()} disabled={!files.length && !chats.length}>
          {seen > 0 && seen < files.length ? "Continue the review" : "Open code review"}
        </button>
      </div>
      {chats.length > 0 && (
        <ul className="rv-mr-asks">
          {chats.map((c) => (
            <li key={c.id}>
              <button onClick={() => onOpen(c.anchor?.path)}>
                <Sparkles size={12} />
                <span className="mono">{c.anchor?.path.split("/").pop()}</span>
                <span className="muted">{c.anchor && rangeLabel(c.anchor)}</span>
                <span className="grow" />
                {c.status === "running" ? <LoaderCircle size={12} className="spin muted" /> : c.unread > 0 ? <span className="rv-ask-new">New reply</span> : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface TreeDir {
  name: string;
  path: string;
  dirs: TreeDir[];
  files: FileChange[];
}

/** Folders first, then files, by name; a folder with a single subfolder and no file is merged into it (`src/lib`). */
function fileTree(files: FileChange[]): TreeDir {
  const root: TreeDir = { name: "", path: "", dirs: [], files: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let node = root;
    parts.slice(0, -1).forEach((part, i) => {
      const path = parts.slice(0, i + 1).join("/");
      let d = node.dirs.find((x) => x.path === path);
      if (!d) node.dirs.push((d = { name: part, path, dirs: [], files: [] }));
      node = d;
    });
    node.files.push(f);
  }
  const tidy = (d: TreeDir): TreeDir => {
    d.dirs = d.dirs.map(tidy).sort((a, b) => a.name.localeCompare(b.name));
    d.files.sort((a, b) => a.path.localeCompare(b.path));
    if (d.path && d.dirs.length === 1 && d.files.length === 0) {
      const only = d.dirs[0];
      return { ...only, name: `${d.name}/${only.name}` };
    }
    return d;
  };
  return tidy(root);
}

const treeOrder = (d: TreeDir): FileChange[] => [...d.dirs.flatMap(treeOrder), ...d.files];
const treeFiles = (d: TreeDir): FileChange[] => [...d.dirs.flatMap(treeFiles), ...d.files];

/**
 * The manual code review, over the whole session: changed files on the left (a list or a folder
 * tree), one file's diff on the right. ‹ › and the arrow keys move between files; marking a file
 * "Viewed" moves on to the next one not viewed yet. Select one or more lines (click or drag the
 * line numbers, shift-click to extend) to open an "Ask AI" block there: its own Claude
 * conversation about those lines only, separate from the session's and from the other blocks.
 */
export function CodeReview({ ws, readOnly, initialPath, onCurrent, onFix, onClose }: {
  ws: Session;
  readOnly?: boolean;
  initialPath?: string;
  /** The file shown, to reopen on it. */
  onCurrent?: (path: string) => void;
  /** Hand a finding of the AI review to the session to fix. */
  onFix?: (text: string) => void;
  onClose: () => void;
}) {
  const reviewQ = useQuery<Review>("review.get", { sessionId: ws.id });
  const findings = useMemo(() => reviewQ.data?.findings ?? [], [reviewQ.data]);
  const findingsOf = (path: string) => findings.filter((x) => x.file === path);
  const { snap, toast } = useStore();
  const changesQ = useQuery<FileChange[]>("git.changes", { sessionId: ws.id });
  const files = useMemo(() => changesQ.data ?? [], [changesQ.data]);
  const chats = useMemo(() => (snap.reviewChats ?? []).filter((c) => c.reviewOf === ws.id), [snap.reviewChats, ws.id]);
  const [viewed, setViewed] = useViewed(ws.id);
  const [filter, setFilter] = useState("");
  const [mode, setMode] = useState<"list" | "tree">(() => (localStorage.getItem(modeKey) === "list" ? "list" : "tree"));
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [current, setCurrent] = useState<string | null>(initialPath ?? null);
  useEffect(() => {
    if (current) onCurrent?.(current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);
  const diffBox = useRef<HTMLDivElement>(null);

  useEffect(() => localStorage.setItem(modeKey, mode), [mode]);

  // ⌘F: find in the file shown. The query stays from one file to the next.
  const [findOpen, setFindOpen] = useState(false);
  const [findQ, setFindQ] = useState<FindQuery>(emptyFind);
  const [findCur, setFindCur] = useState(0);
  const [findTotal, setFindTotal] = useState(0);
  const [findTick, setFindTick] = useState(0);
  const findRe = useMemo(() => {
    const r = findOpen ? findRegex(findQ) : null;
    return r instanceof RegExp ? r : null;
  }, [findOpen, findQ]);
  const findAt = findTotal ? Math.min(findCur, findTotal - 1) : 0;
  const findStep = (dir: 1 | -1) => findTotal && setFindCur((findAt + dir + findTotal) % findTotal);
  useEffect(() => setFindCur(0), [findQ, current]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const cmd = e.metaKey && !e.ctrlKey && !e.altKey;
      if (cmd && !e.shiftKey && e.code === "KeyF") {
        e.preventDefault();
        e.stopPropagation();
        // A selection on one line of the diff becomes the query, as in VS Code.
        const picked = window.getSelection()?.toString() ?? "";
        const sel = window.getSelection()?.anchorNode;
        if (picked && !picked.includes("\n") && sel && diffBox.current?.contains(sel)) setFindQ((q) => ({ ...q, text: picked }));
        setFindOpen(true);
        setFindTick((t) => t + 1);
      } else if (findOpen && cmd && e.code === "KeyG") {
        e.preventDefault();
        e.stopPropagation();
        findStep(e.shiftKey ? -1 : 1);
      } else if (findOpen && e.key === "Escape") {
        const t = e.target as HTMLElement;
        // Escape in an Ask AI box closes that box, not the find bar.
        if (!t.closest(".find-bar") && t.closest("textarea, [contenteditable=true], input")) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        setFindOpen(false);
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  });

  const q = filter.trim().toLowerCase();
  const shown = useMemo(() => files.filter((f) => f.path.toLowerCase().includes(q)), [files, q]);
  const tree = useMemo(() => fileTree(shown), [shown]);
  // ‹ › follow the order the files are shown in.
  const order = useMemo(() => (mode === "tree" ? treeOrder(tree) : shown), [mode, tree, shown]);
  const paths = useMemo(() => new Set(files.map((f) => f.path)), [files]);
  const orphans = chats.filter((c) => c.anchor && !paths.has(c.anchor.path));

  // Start on the first file not viewed yet.
  useEffect(() => {
    if (current && (paths.has(current) || current === ORPHANS)) return;
    if (!order.length) return;
    setCurrent((order.find((f) => !viewed.has(f.path)) ?? order[0]).path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order, paths]);

  const idx = order.findIndex((f) => f.path === current);
  const file = files.find((f) => f.path === current) ?? null;
  const go = (path: string | undefined) => {
    if (!path) return;
    setCurrent(path);
    // Unfold the folders on the way to it.
    setClosed((cur) => new Set([...cur].filter((d) => !path.startsWith(`${d}/`))));
    diffBox.current?.scrollTo({ top: 0 });
  };
  // The file shown stays in sight in the list.
  const filesBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    filesBox.current?.querySelector('.cr-file[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [current, mode]);
  const prev = idx > 0 ? order[idx - 1].path : undefined;
  const next = idx >= 0 && idx < order.length - 1 ? order[idx + 1].path : undefined;
  const seen = files.filter((f) => viewed.has(f.path)).length;

  const toggleViewed = (path: string) => {
    const on = !viewed.has(path);
    setViewed(path, on);
    if (!on || path !== current) return;
    // On to the next file not viewed yet, after this one, then from the top.
    const after = [...order.slice(idx + 1), ...order.slice(0, Math.max(idx, 0))].find((f) => !viewed.has(f.path) && f.path !== path);
    if (after) go(after.path);
    else toast("Every file is viewed.");
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("input:not([type=checkbox]), textarea, select, [contenteditable=true]") || e.metaKey || e.ctrlKey || e.altKey) return;
      // A checkbox with the focus toggles itself on Space.
      if (e.key === " " && t.matches("input[type=checkbox]")) return;
      // ← ↑ previous file, → ↓ next one; Space marks the file shown viewed (and moves on) or not.
      if (e.key === "Escape") onClose();
      else if (e.key === " ") {
        // Not also a click on the button that has the focus.
        if (t.closest("button")) (t as HTMLElement).blur();
        if (current && files.some((f) => f.path === current)) toggleViewed(current);
      }
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") prev && go(prev);
      else if (e.key === "ArrowRight" || e.key === "ArrowDown") next && go(next);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  const asks = (path: string) => chats.filter((c) => c.anchor?.path === path).length;
  const fileRow = (f: FileChange, depth: number, label: string) => {
    const n = asks(f.path);
    const nf = findingsOf(f.path).length;
    const seen = viewed.has(f.path);
    return (
      <div key={f.path} className="cr-row">
      <button className={clsx("cr-file", f.path === current && "on", seen && "viewed")} style={{ paddingLeft: 8 + depth * 14 }} onClick={() => go(f.path)} title={f.path} aria-current={f.path === current ? "true" : undefined}>
        <span className={clsx("rv-mr-kind", f.kind)} aria-label={f.kind} />
        <span className={clsx("cr-name", label.includes("/") && "path")}>
          <span>{label}</span>
        </span>
        {nf > 0 && (
          <span className="rv-mr-f" title={`${nf} AI review finding${nf > 1 ? "s" : ""}`}>
            <CircleAlert size={10} />
            {nf}
          </span>
        )}
        {n > 0 && (
          <span className="rv-mr-n" title={`${n} Ask AI block${n > 1 ? "s" : ""}`}>
            <Sparkles size={10} />
            {n}
          </span>
        )}
        <span className="cr-stat">
          {f.add > 0 && <span className="add">+{f.add}</span>}
          {f.del > 0 && <span className="del">−{f.del}</span>}
        </span>
        <span className="cr-check" />
      </button>
      {/* Viewed, right from the list: it does not move to another file. */}
      <button className={clsx("cr-tick", seen && "on")} role="checkbox" aria-checked={seen} aria-label={`Viewed: ${f.path}`} title={seen ? "Mark as not viewed" : "Mark as viewed"} onClick={() => setViewed(f.path, !seen)}>
        <Check size={11} strokeWidth={2.5} />
      </button>
      </div>
    );
  };
  const dirRows = (d: TreeDir, depth: number): React.ReactNode[] =>
    [
      ...d.dirs.flatMap((c) => {
        const open = !closed.has(c.path) || !!q;
        const all = treeFiles(c);
        const done = all.every((f) => viewed.has(f.path));
        const seenN = all.filter((f) => viewed.has(f.path)).length;
        return [
          <div key={`d:${c.path}`} className="cr-row">
          <button
            className="cr-dir"
            style={{ paddingLeft: 8 + depth * 14 }}
            aria-expanded={open}
            onClick={() =>
              setClosed((cur) => {
                const nx = new Set(cur);
                if (nx.has(c.path)) nx.delete(c.path);
                else nx.add(c.path);
                return nx;
              })
            }
            title={c.path}
          >
            <ChevronRight size={12} className={clsx("chev", open && "open")} />
            {open ? <FolderOpen size={13} strokeWidth={1.75} /> : <Folder size={13} strokeWidth={1.75} />}
            <span className="cr-name">{c.name}</span>
            <span className="cr-count">{done ? "" : `${seenN}/${all.length}`}</span>
          </button>
          <button className={clsx("cr-tick", done && "on", !done && seenN > 0 && "some")} role="checkbox" aria-checked={done ? true : seenN > 0 ? "mixed" : false} aria-label={`Viewed: every file in ${c.path}`} title={done ? "Mark the folder as not viewed" : "Mark the whole folder as viewed"} onClick={() => setViewed(all.map((f) => f.path), !done)}>
            <Check size={11} strokeWidth={2.5} />
          </button>
          </div>,
          ...(open ? dirRows(c, depth + 1) : []),
        ];
      }),
      ...d.files.map((f) => fileRow(f, depth, f.path.split("/").pop()!)),
    ];

  const dir = file && file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/") + 1) : "";

  return (
    <div className="cr" role="dialog" aria-label="Code review">
      <header className="cr-head">
        <button className="icon-btn" onClick={onClose} title="Close (Esc)" aria-label="Close code review">
          <X size={15} />
        </button>
        <MessageSquareCode size={15} strokeWidth={1.75} />
        <b>Code review</b>
        {ws.branch && <span className="mono muted cr-branch">{ws.branch}</span>}
        <span className="spacer" />
        <span className="cr-progress">
          {seen} of {files.length} viewed
          <span className="rv-mr-bar" aria-hidden>
            <span style={{ width: files.length ? `${(seen / files.length) * 100}%` : 0 }} />
          </span>
        </span>
      </header>
      <div className="cr-body">
        <aside className="cr-side" aria-label="Changed files">
          <div className="cr-tools">
            <input className="rv-mr-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter files…" aria-label="Filter files" />
            <div className="seg" role="radiogroup" aria-label="Show files as">
              <button role="radio" aria-checked={mode === "tree"} className={clsx(mode === "tree" && "on")} onClick={() => setMode("tree")} title="Tree">
                <FolderTree size={14} strokeWidth={1.75} />
              </button>
              <button role="radio" aria-checked={mode === "list"} className={clsx(mode === "list" && "on")} onClick={() => setMode("list")} title="List">
                <List size={14} strokeWidth={1.75} />
              </button>
            </div>
          </div>
          <div className="cr-files" ref={filesBox}>
            {changesQ.error && <p className="rv-why">{changesQ.error}</p>}
            {changesQ.data && !files.length && <p className="rv-why">No changes against the base branch.</p>}
            {mode === "tree" ? dirRows(tree, 0) : shown.map((f) => fileRow(f, 0, f.path))}
            {q && !shown.length && files.length > 0 && <p className="rv-why">No file matches.</p>}
            {orphans.length > 0 && (
              <button className={clsx("cr-file", current === ORPHANS && "on")} onClick={() => setCurrent(ORPHANS)}>
                <Sparkles size={12} />
                <span className="cr-name">Files no longer changed</span>
                <span className="rv-mr-n">{orphans.length}</span>
              </button>
            )}
          </div>
        </aside>
        <main className="cr-main">
          {file ? (
            <>
              <div className="cr-file-head">
                <span className="rv-mr-path grow" title={file.path}>
                  <span className="muted">{dir}</span>
                  {file.path.slice(dir.length)}
                </span>
                <span className="rv-mr-stat">
                  {file.add > 0 && <span className="add">+{file.add}</span>}
                  {file.del > 0 && <span className="del">−{file.del}</span>}
                </span>
                <div className="cr-nav">
                  <button className="icon-btn sm" onClick={() => go(prev)} disabled={!prev} title="Previous file (← or ↑)" aria-label="Previous file">
                    <ChevronLeft size={15} />
                  </button>
                  <span className="cr-pos">
                    {idx + 1} / {order.length}
                  </span>
                  <button className="icon-btn sm" onClick={() => go(next)} disabled={!next} title="Next file (→ or ↓)" aria-label="Next file">
                    <ChevronRight size={15} />
                  </button>
                </div>
                <label className={clsx("rv-mr-viewed", viewed.has(file.path) && "on")}>
                  <input type="checkbox" checked={viewed.has(file.path)} onChange={() => toggleViewed(file.path)} />
                  Viewed
                </label>
              </div>
              {findOpen && (
                <FindBar query={findQ} onQuery={setFindQ} total={findTotal} current={findAt} onStep={findStep} onClose={() => setFindOpen(false)} focusTick={findTick} />
              )}
              <div className="cr-diff" ref={diffBox}>
                <FileDiff key={file.path} sessionId={ws.id} f={file} chats={chats.filter((c) => c.anchor?.path === file.path)} findings={findingsOf(file.path)} onFix={onFix} readOnly={readOnly} find={findRe} findAt={findAt} onFindTotal={setFindTotal} />
              </div>
            </>
          ) : current === ORPHANS ? (
            <div className="cr-diff">
              <p className="rv-why cr-pad">These blocks are about files this session no longer changes.</p>
              {orphans.map((c) => (
                <AskBlock key={c.id} chat={c} readOnly={readOnly} outdated />
              ))}
            </div>
          ) : (
            <div className="cr-empty">{changesQ.data ? "Pick a file." : "Loading the changes…"}</div>
          )}
        </main>
      </div>
    </div>
  );
}

const ORPHANS = "\u0000orphans";

function FileDiff({ sessionId, f, chats, findings, onFix, readOnly, find, findAt = 0, onFindTotal }: {
  sessionId: string;
  f: FileChange;
  chats: Session[];
  findings: Finding[];
  onFix?: (text: string) => void;
  readOnly?: boolean;
  /** The find bar's query, when it is open. */
  find?: RegExp | null;
  /** The match in focus, counted from the top of the diff. */
  findAt?: number;
  onFindTotal?: (n: number) => void;
}) {
  const { act, toast } = useStore();
  const diffQ = useQuery<DiffLine[]>("git.diff", { sessionId, path: f.path });
  const rows = useMemo(() => withOldNumbers(diffQ.data ?? []), [diffQ.data]);
  const lang = f.path.split(".").pop() ?? "";

  // Find: every match of the query in the code lines, in order, and the marks of each row.
  const hits = useMemo(() => {
    const list: { row: number; from: number; to: number }[] = [];
    if (find) rows.forEach((r, row) => r.k !== "h" && matchesIn(r.s, find).forEach((m) => list.push({ row, ...m })));
    return list;
  }, [rows, find]);
  useEffect(() => onFindTotal?.(hits.length), [hits.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onFindTotal?.(0), []); // eslint-disable-line react-hooks/exhaustive-deps
  const marks = useMemo(() => {
    const by = new Map<number, Mark[]>();
    hits.forEach((h, i) => by.set(h.row, [...(by.get(h.row) ?? []), { from: h.from, to: h.to, current: i === findAt }]));
    return by;
  }, [hits, findAt]);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    root.current?.querySelector("mark.find-hit.cur")?.scrollIntoView({ block: "center" });
  }, [hits, findAt]);

  // Selection, as row indices; `drag` while the mouse button is down on the line numbers.
  const [sel, setSel] = useState<{ a: number; b: number } | null>(null);
  const [drag, setDrag] = useState(false);
  useEffect(() => {
    if (!drag) return;
    const up = () => setDrag(false);
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, [drag]);
  const lo = sel ? Math.min(sel.a, sel.b) : -1;
  const hi = sel ? Math.max(sel.a, sel.b) : -1;
  const draft = sel && !drag ? anchorOf(f.path, rows, lo, hi) : null;
  // Escape closes the Ask AI box being written, and only it (not the review).
  useEffect(() => {
    if (!draft) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setSel(null);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [!!draft]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (i: number, e: React.MouseEvent) => {
    if (readOnly || rows[i].k === "h" || e.button !== 0) return;
    e.preventDefault();
    setSel((cur) => (e.shiftKey && cur ? { a: cur.a, b: i } : { a: i, b: i }));
    setDrag(true);
  };

  // Findings of the AI review: under their line, or on top when that line is not in the diff.
  const rowOfLine = (line?: number | null) => (line ? rows.findIndex((r) => r.k !== "d" && r.k !== "h" && r.n === line) : -1);
  const findingsAt = useMemo(() => {
    const at = new Map<number, Finding[]>();
    const top: Finding[] = [];
    for (const x of findings) {
      const i = rowOfLine(x.line);
      if (i < 0) top.push(x);
      else at.set(i, [...(at.get(i) ?? []), x]);
    }
    return { at, top };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findings, rows]);
  const topLines = new Set(findingsAt.top.map((x) => x.line ?? 0));

  // Where each block goes: after the last line it is about; under its finding when that one is on
  // top; at the end when its line is gone.
  const placed = useMemo(() => {
    const at = new Map<number, Session[]>();
    const top = new Map<number, Session[]>();
    const lost: Session[] = [];
    for (const c of chats) {
      const a = c.anchor!;
      const i = rows.findIndex((r) => lineOn(r, a.side) === a.to);
      if (i >= 0) at.set(i, [...(at.get(i) ?? []), c]);
      else if (a.side === "new" && a.from === a.to && topLines.has(a.to)) top.set(a.to, [...(top.get(a.to) ?? []), c]);
      else lost.push(c);
    }
    return { at, top, lost };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chats, rows, findings]);
  const asked = (r: Row) => chats.some((c) => {
    const x = lineOn(r, c.anchor!.side);
    return x !== undefined && x >= c.anchor!.from && x <= c.anchor!.to;
  });

  const ask: Send = async (text, options, attachments) => {
    if (!draft) return;
    const r = await act(rpc<{ id: string }>("review.chatCreate", { sessionId, ...draft, ...(options ?? {}) }));
    if (!r) return;
    setSel(null);
    await act(rpc("session.send", { id: r.id, text, excerpts: [{ path: draft.path, from: draft.from, to: draft.to, text: draft.text }], ...(attachments?.length ? { attachments } : {}) }));
  };

  // A finding asked about: its own Ask AI block, anchored on its line, starting from the finding.
  const [asking, setAsking] = useState<Finding | null>(null);
  const [fixed, setFixed] = useState<Set<string>>(new Set());
  const askFinding = (x: Finding): Send => async (text, options, attachments) => {
    const line = x.line ?? 1;
    const i = rowOfLine(x.line);
    const excerpt = i >= 0 ? anchorOf(f.path, rows, i, i) : null;
    const anchor: ReviewAnchor = excerpt ?? { path: f.path, side: "new", from: line, to: line, text: "" };
    const r = await act(rpc<{ id: string }>("review.chatCreate", { sessionId, ...anchor, ...(options ?? {}) }));
    if (!r) return;
    setAsking(null);
    const about = [`About this finding of the AI code review (${x.severity}): ${x.title}`, x.detail, x.fix && `Suggested fix: ${x.fix}`].filter(Boolean).join("\n");
    await act(rpc("session.send", { id: r.id, text: `${about}\n\n${text}`, ...(anchor.text ? { excerpts: [{ path: anchor.path, from: anchor.from, to: anchor.to, text: anchor.text }] } : {}), ...(attachments?.length ? { attachments } : {}) }));
  };
  const fix = (x: Finding) => {
    if (!onFix) return;
    onFix(fixText(x));
    setFixed((cur) => new Set(cur).add(x.title));
    toast("Sent to Claude: it fixes it after what it is doing");
  };
  const finding = (x: Finding, k: number) => (
    <Fragment key={`f${k}:${x.title}`}>
      <FindingCard x={x} readOnly={readOnly || !onFix} fixed={fixed.has(x.title)} onFix={() => fix(x)} onAsk={() => setAsking(asking === x ? null : x)} />
      {asking === x && (
        <div className="rv-ask draft">
          <div className="rv-ask-head">
            <Sparkles size={13} />
            <b>Ask AI</b>
            <span className="muted">about this finding</span>
            <span className="spacer" />
            <button className="btn sm" onClick={() => setAsking(null)}>
              Cancel
            </button>
          </div>
          <div className="rv-ask-foot">
            <Composer key={x.title} onSend={askFinding(x)} placeholder="Ask about this finding, or how to fix it here…" autoFocus />
          </div>
        </div>
      )}
    </Fragment>
  );

  return (
        <div ref={root} className={clsx("rv-mr-diff", drag && "dragging")} role="grid" aria-label={`Diff of ${f.path}`}>
          {findingsAt.top.map((x, k) => (
            <Fragment key={`top${k}`}>
              {finding(x, k)}
              {placed.top.get(x.line ?? 1)?.map((c) => <AskBlock key={c.id} chat={c} readOnly={readOnly} />)}
            </Fragment>
          ))}
          {!diffQ.data && <div className="rv-mr-empty">Loading…</div>}
          {diffQ.data && rows.length === 0 && <div className="rv-mr-empty">{f.kind === "deleted" ? "File deleted." : "No textual change (binary or mode change)."}</div>}
          {rows.map((r, i) => (
            <Fragment key={i}>
              {r.k === "h" ? (
                <div className="rv-ml h">
                  <span className="g" />
                  <span className="c">{r.s}</span>
                </div>
              ) : (
                <div
                  className={clsx("rv-ml", r.k, i >= lo && i <= hi && "sel", asked(r) && "asked")}
                  onMouseEnter={() => drag && setSel((cur) => (cur ? { a: cur.a, b: i } : cur))}
                >
                  <span className="g" onMouseDown={(e) => pick(i, e)} title={readOnly ? undefined : "Select lines to ask Claude about them"}>
                    <span className="o">{r.k === "a" ? "" : r.o}</span>
                    <span className="n">{r.k === "d" ? "" : r.n}</span>
                    {!readOnly && (
                      <span className="plus" aria-hidden>
                        <Plus size={11} strokeWidth={2.5} />
                      </span>
                    )}
                  </span>
                  <span className="sign">{r.k === "a" ? "+" : r.k === "d" ? "−" : ""}</span>
                  <span className="c">{highlight(r.s, lang, marks.get(i))}</span>
                </div>
              )}
              {draft && i === hi && (
                <div className="rv-ask draft">
                  <div className="rv-ask-head">
                    <Sparkles size={13} />
                    <b>Ask AI</b>
                    <span className="muted">{rangeLabel(draft)}{draft.side === "old" ? " (removed)" : ""}</span>
                    <span className="spacer" />
                    <button className="btn sm" onClick={() => setSel(null)}>
                      Cancel
                    </button>
                  </div>
                  <div className="rv-ask-foot">
                    <Composer key={`${lo}-${hi}`} onSend={ask} placeholder="Ask a question or request a change about these lines…" autoFocus />
                  </div>
                </div>
              )}
              {findingsAt.at.get(i)?.map((x, k) => finding(x, k))}
              {placed.at.get(i)?.map((c) => <AskBlock key={c.id} chat={c} readOnly={readOnly} />)}
            </Fragment>
          ))}
          {placed.lost.map((c) => (
            <AskBlock key={c.id} chat={c} readOnly={readOnly} outdated />
          ))}
        </div>
  );
}

/** A finding of the AI code review, in the diff: fix it (the session does), or ask AI about it here. */
function FindingCard({ x, readOnly, fixed, onFix, onAsk }: { x: Finding; readOnly?: boolean; fixed: boolean; onFix: () => void; onAsk: () => void }) {
  return (
    <div className="rv-find" role="note" aria-label={`AI review finding: ${x.title}`}>
      <div className="rv-find-head">
        <span className={clsx("lvl", x.severity)}>{levelLabel[x.severity]}</span>
        <b>{x.title}</b>
        {x.line ? <span className="muted mono">:{x.line}</span> : null}
        <span className="spacer" />
        {!readOnly && (
          <>
            <button className="btn sm" onClick={onAsk}>
              <Sparkles size={12} /> Ask AI
            </button>
            <button className="btn sm" onClick={onFix} disabled={fixed} title="Send it to the session's Claude, after what it is doing">
              <Wrench size={12} /> {fixed ? "Fix requested" : "Fix"}
            </button>
          </>
        )}
      </div>
      {x.detail && <p>{x.detail}</p>}
      {x.fix && (
        <p className="rv-fix">
          <b>Suggested fix</b> {x.fix}
        </p>
      )}
    </div>
  );
}

/** One "Ask AI" block: its own conversation about the lines it is anchored to. */
function AskBlock({ chat, readOnly, outdated }: { chat: Session; readOnly?: boolean; outdated?: boolean }) {
  const { act } = useStore();
  const [open, setOpen] = useState(true);
  const a = chat.anchor!;
  const running = chat.status === "running";
  const send: Send = (text, _options, attachments, whenBusy) => {
    act(rpc("session.send", { id: chat.id, text, ...(attachments?.length ? { attachments } : {}), ...(whenBusy ? { whenBusy } : {}) }));
  };
  const remove = () => act(rpc("session.delete", { id: chat.id, removeWorktree: false }), "Ask AI block deleted");
  return (
    <div className={clsx("rv-ask", !open && "folded")}>
      <div className="rv-ask-head">
        <button className="rv-ask-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <ChevronRight size={13} className={clsx("chev", open && "open")} />
          <Sparkles size={13} />
          <b>Ask AI</b>
          <span className="muted">
            {rangeLabel(a)}
            {a.side === "old" ? " (removed)" : ""}
          </span>
        </button>
        {running && (
          <span className="rv-ask-run">
            <LoaderCircle size={12} className="spin" /> Working
          </span>
        )}
        {!running && chat.unread > 0 && <span className="rv-ask-new">New reply</span>}
        <span className="spacer" />
        {!readOnly && (
          <button className="icon-btn sm" title="Delete this block" aria-label="Delete this Ask AI block" onClick={remove}>
            <Trash2 size={12} />
          </button>
        )}
      </div>
      {open && (
        <>
          {outdated && (
            <div className="rv-ask-outdated">
              <span className="muted">These lines changed since — as they were:</span>
              <pre>{a.text}</pre>
            </div>
          )}
          <ChatBody chat={chat} />
          {!readOnly && (
            <div className="rv-ask-foot">
              <ChatComposer chat={chat} onSend={send} placeholder="Reply, or ask for a change…" />
            </div>
          )}
        </>
      )}
    </div>
  );
}
