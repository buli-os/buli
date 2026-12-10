import clsx from "clsx";
import { FileCode2, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "../../api";
import { useQuery } from "../../store";
import { highlight } from "../../shared/highlight";

interface Match {
  path: string;
  line: number;
  col: number;
  len: number;
  text: string;
}
type Row = { kind: "file"; path: string } | { kind: "text"; m: Match };

const MAX_FILES = 8;

/** Rank file names: the base name first, then the start of a path segment, then anywhere. */
function fileMatches(paths: string[], q: string): string[] {
  const s = q.toLowerCase();
  const scored: [number, string][] = [];
  for (const p of paths) {
    const lp = p.toLowerCase();
    const base = lp.slice(lp.lastIndexOf("/") + 1);
    const score = base === s ? 0 : base.startsWith(s) ? 1 : base.includes(s) ? 2 : lp.includes(`/${s}`) ? 3 : lp.includes(s) ? 4 : -1;
    if (score >= 0) scored.push([score * 1000 + p.length, p]);
  }
  return scored.sort((a, b) => a[0] - b[0]).slice(0, MAX_FILES).map(([, p]) => p);
}

/**
 * ⇧⌘K: find a file by name or text in the files of the checkout the IDE shows, like Find in
 * Files. ↑↓ move, ↵ opens the file at the line, the selected match is previewed below.
 */
export function IdeSearch({ spaceId, checkoutId, where, paths, onOpen, onClose }: {
  spaceId: string;
  checkoutId: string;
  where: string;
  paths: string[];
  onOpen: (path: string, line?: number) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState(() => sessionStorage.getItem("buli.ide.search") ?? "");
  const [opts, setOpts] = useState({ case: false, word: false, regex: false });
  const [res, setRes] = useState<{ q: string; matches: Match[]; truncated: boolean; error?: string } | null>(null);
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  useEffect(() => {
    input.current?.select();
  }, []);
  useEffect(() => sessionStorage.setItem("buli.ide.search", q), [q]);

  // Text search, debounced; only the latest answer counts.
  useEffect(() => {
    const query = q.trim() ? q : "";
    if (!query) return setRes(null);
    const n = ++seq.current;
    const t = setTimeout(() => {
      rpc<{ matches: Match[]; truncated: boolean }>("files.search", { spaceId, checkoutId, query, ...opts })
        .then((r) => n === seq.current && setRes({ q: query, ...r }))
        .catch((e) => n === seq.current && setRes({ q: query, matches: [], truncated: false, error: (e as Error).message }));
    }, 180);
    return () => clearTimeout(t);
  }, [q, opts, spaceId, checkoutId]);

  const files = useMemo(() => (q.trim() && !opts.regex ? fileMatches(paths, q.trim()) : []), [paths, q, opts.regex]);
  const rows: Row[] = useMemo(() => [...files.map((path) => ({ kind: "file" as const, path })), ...(res?.matches ?? []).map((m) => ({ kind: "text" as const, m }))], [files, res]);
  useEffect(() => setCursor(0), [q, opts]);
  useEffect(() => {
    listRef.current?.querySelector(".fs-hl")?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const cur = rows[Math.min(cursor, rows.length - 1)];
  const pick = (r: Row | undefined) => {
    if (!r) return;
    if (r.kind === "file") onOpen(r.path);
    else onOpen(r.m.path, r.m.line);
    onClose();
  };
  const fileCount = new Set(res?.matches.map((m) => m.path)).size;
  const toggle = (k: keyof typeof opts, label: string, title: string) => (
    <button className={clsx("fs-opt", opts[k] && "on")} aria-pressed={opts[k]} title={title} onClick={() => setOpts((o) => ({ ...o, [k]: !o[k] }))}>
      {label}
    </button>
  );

  return (
    <div className="overlay cp-overlay" onMouseDown={onClose}>
      <div className="cp fs" role="dialog" aria-label="Search in files" onMouseDown={(e) => e.stopPropagation()}>
        <div className="cp-input">
          <Search size={16} strokeWidth={1.75} />
          <input
            ref={input}
            autoFocus
            value={q}
            placeholder="Search file names and contents"
            aria-label="Search in files"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setCursor((c) => Math.min(c + 1, rows.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setCursor((c) => Math.max(c - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                pick(cur);
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
          />
          {toggle("case", "Aa", "Match case")}
          {toggle("word", "W", "Whole words")}
          {toggle("regex", ".*", "Regular expression")}
        </div>
        <div className="fs-where">
          <span>{where}</span>
          <span className="spacer" />
          {res && !res.error && (
            <span>
              {res.matches.length}
              {res.truncated ? "+" : ""} match{res.matches.length === 1 ? "" : "es"} in {fileCount} file{fileCount === 1 ? "" : "s"}
            </span>
          )}
        </div>
        <div className="cp-list fs-list" ref={listRef} role="listbox">
          {!q.trim() && <div className="cp-empty">Type to search file names and the text of every file on this branch.</div>}
          {res?.error && <div className="cp-empty">{res.error}</div>}
          {q.trim() && res && !res.error && rows.length === 0 && <div className="cp-empty">Nothing matches “{q}”.</div>}
          {files.length > 0 && <div className="cp-label">Files</div>}
          {rows.map((r, i) => {
            const label = i === files.length && res?.matches.length ? <div key="l-text" className="cp-label">In files</div> : null;
            const hl = i === Math.min(cursor, rows.length - 1);
            return (
              <div key={r.kind === "file" ? `f:${r.path}` : `t:${r.m.path}:${r.m.line}:${i}`}>
                {label}
                {r.kind === "file" ? (
                  <button role="option" aria-selected={hl} className={clsx("fs-row", hl && "fs-hl")} onMouseMove={() => setCursor(i)} onClick={() => pick(r)}>
                    <FileCode2 size={13} strokeWidth={1.75} className="fs-ic" />
                    <span className="fs-text">{r.path.split("/").pop()}</span>
                    <span className="fs-loc">{r.path.split("/").slice(0, -1).join("/")}</span>
                  </button>
                ) : (
                  <button role="option" aria-selected={hl} className={clsx("fs-row", hl && "fs-hl")} onMouseMove={() => setCursor(i)} onClick={() => pick(r)}>
                    <span className="fs-text mono">
                      <Marked m={r.m} />
                    </span>
                    <span className="fs-loc">
                      {r.m.path.split("/").pop()} {r.m.line}
                    </span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {cur?.kind === "text" && <Preview spaceId={spaceId} checkoutId={checkoutId} m={cur.m} />}
        <div className="cp-foot">
          <span>
            <kbd>↑↓</kbd>move
          </span>
          <span>
            <kbd>↵</kbd>open
          </span>
          <span>
            <kbd>esc</kbd>close
          </span>
        </div>
      </div>
    </div>
  );
}

/** The matched line, trimmed to the match and with it marked. */
function Marked({ m }: { m: Match }) {
  const chars = [...m.text];
  const start = Math.max(0, m.col - 40);
  const lead = chars.slice(start, m.col).join("").replace(/^\s+/, "");
  return (
    <>
      {start > 0 && "…"}
      {lead}
      <mark>{chars.slice(m.col, m.col + m.len).join("")}</mark>
      {chars.slice(m.col + m.len, m.col + m.len + 160).join("")}
    </>
  );
}

function Preview({ spaceId, checkoutId, m }: { spaceId: string; checkoutId: string; m: Match }) {
  const q = useQuery<{ text?: string }>("files.read", { spaceId, checkoutId, path: m.path }, { live: false });
  const ref = useRef<HTMLDivElement>(null);
  const lines = q.data?.text?.replace(/\n$/, "").split("\n") ?? [];
  const lang = m.path.split(".").pop() ?? "";
  useEffect(() => {
    ref.current?.querySelector(".cl.hit")?.scrollIntoView({ block: "center" });
  }, [m.path, m.line, q.data]);
  return (
    <div className="fs-preview">
      <div className="fs-preview-head mono">
        {m.path}:{m.line}
      </div>
      <div className="code fs-code" ref={ref}>
        {lines.slice(Math.max(0, m.line - 41), m.line + 40).map((l, i) => {
          const n = Math.max(0, m.line - 41) + i + 1;
          return (
            <div key={n} className={clsx("cl", n === m.line && "hit")}>
              <span className="ln">{n}</span>
              <span className="lc">{highlight(l, lang)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
