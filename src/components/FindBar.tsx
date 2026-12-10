import clsx from "clsx";
import { ArrowDown, ArrowUp, CaseSensitive, Regex, WholeWord, X } from "lucide-react";
import { useEffect, useRef } from "react";

export interface FindQuery {
  text: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export const emptyFind: FindQuery = { text: "", caseSensitive: false, wholeWord: false, regex: false };

/** The query as a global regex, or null when there is nothing to look for; `invalid` for a broken regex. */
export function findRegex(q: FindQuery): RegExp | null | "invalid" {
  if (!q.text) return null;
  let src = q.regex ? q.text : q.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (q.wholeWord) src = `\\b(?:${src})\\b`;
  try {
    return new RegExp(src, q.caseSensitive ? "g" : "gi");
  } catch {
    return "invalid";
  }
}

/** Where the query matches in `line`, as `[from, to)` ranges (empty matches skipped). */
export function matchesIn(line: string, re: RegExp): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  re.lastIndex = 0;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    out.push({ from: m.index, to: m.index + m[0].length });
    if (out.length > 1000) break;
  }
  return out;
}

/**
 * The find bar of a code view (⌘F): the query and its options, "3 of 12", previous / next.
 * Enter and ⌘G go to the next match, ⇧Enter and ⇧⌘G to the previous one; Escape closes it.
 */
export function FindBar({ query, onQuery, total, current, onStep, onClose, focusTick }: {
  query: FindQuery;
  onQuery: (q: FindQuery) => void;
  total: number;
  /** Index of the match in focus, from 0. */
  current: number;
  onStep: (dir: 1 | -1) => void;
  onClose: () => void;
  /** Changes each time ⌘F is pressed, to focus and select the field again. */
  focusTick: number;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focusTick]);
  const re = findRegex(query);
  const invalid = re === "invalid";
  const toggle = (k: "caseSensitive" | "wholeWord" | "regex") => {
    onQuery({ ...query, [k]: !query[k] });
    input.current?.focus();
  };
  const opt = (k: "caseSensitive" | "wholeWord" | "regex", label: string, icon: React.ReactNode, keyHint: string) => (
    <button className={clsx("find-opt", query[k] && "on")} onClick={() => toggle(k)} title={`${label} (${keyHint})`} aria-label={label} aria-pressed={query[k]}>
      {icon}
    </button>
  );
  return (
    <div className="find-bar" role="search" aria-label="Find in file">
      <div className={clsx("find-field", invalid && "bad")}>
        <input
          ref={input}
          value={query.text}
          onChange={(e) => onQuery({ ...query, text: e.target.value })}
          placeholder="Find"
          aria-label="Find in file"
          spellCheck={false}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onStep(e.shiftKey ? -1 : 1);
            } else if (e.altKey && e.metaKey) {
              // ⌥⌘C / ⌥⌘W / ⌥⌘R, as in VS Code.
              const k = e.code === "KeyC" ? "caseSensitive" : e.code === "KeyW" ? "wholeWord" : e.code === "KeyR" ? "regex" : null;
              if (k) {
                e.preventDefault();
                toggle(k);
              }
            }
          }}
        />
        {opt("caseSensitive", "Match case", <CaseSensitive size={15} strokeWidth={1.75} />, "⌥⌘C")}
        {opt("wholeWord", "Whole word", <WholeWord size={15} strokeWidth={1.75} />, "⌥⌘W")}
        {opt("regex", "Regular expression", <Regex size={14} strokeWidth={1.75} />, "⌥⌘R")}
      </div>
      <span className={clsx("find-count", query.text && !total && "none")} aria-live="polite">
        {!query.text ? "" : invalid ? "Invalid regex" : total ? `${current + 1} of ${total}` : "No results"}
      </span>
      <button className="icon-btn sm" onClick={() => onStep(-1)} disabled={!total} title="Previous match (⇧Enter)" aria-label="Previous match">
        <ArrowUp size={14} />
      </button>
      <button className="icon-btn sm" onClick={() => onStep(1)} disabled={!total} title="Next match (Enter)" aria-label="Next match">
        <ArrowDown size={14} />
      </button>
      <button className="icon-btn sm" onClick={onClose} title="Close (Esc)" aria-label="Close find">
        <X size={14} />
      </button>
    </div>
  );
}
