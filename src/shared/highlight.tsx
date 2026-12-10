/* ---------- Minimal highlighter: comments, strings, numbers, keywords, JSX tags ---------- */
const TOKEN =
  /(\/\/.*$|#.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|(\b(?:import|from|export|default|const|let|var|function|return|if|else|for|while|type|interface|extends|new|await|async|class|true|false|null|undefined|as|of|in|fn|pub|use|mut|impl|struct|enum|match|def|self)\b)|(<\/?[A-Z][\w.]*|<\/?[a-z][\w-]*(?=[\s>/]))/g;

/** A run of text with its token class ("" for plain text). */
interface Seg {
  at: number;
  text: string;
  cls: string;
}

function segments(line: string, lang: string): Seg[] {
  if (lang === "md") return [{ at: 0, text: line, cls: /^#{1,6}\s/.test(line) ? "tk-k" : "" }];
  if (line.length > 2000) return [{ at: 0, text: line, cls: "" }];
  const out: Seg[] = [];
  let last = 0;
  for (const m of line.matchAll(TOKEN)) {
    if (m.index! > last) out.push({ at: last, text: line.slice(last, m.index), cls: "" });
    const cls = m[1] ? "tk-c" : m[2] ? "tk-s" : m[3] ? "tk-n" : m[4] ? "tk-k" : "tk-t";
    out.push({ at: m.index!, text: m[0], cls });
    last = m.index! + m[0].length;
  }
  if (last < line.length || !out.length) out.push({ at: last, text: line.slice(last), cls: "" });
  return out;
}

/** A range of the line to mark, `[from, to)`; `current` for the find result in focus. */
export interface Mark {
  from: number;
  to: number;
  current?: boolean;
}

/** The line, colored; `marks` (sorted, not overlapping) wrap their text in `<mark>`. */
export function highlight(line: string, lang: string, marks?: Mark[]): React.ReactNode {
  const segs = segments(line, lang);
  if (!marks?.length) {
    if (segs.length === 1 && !segs[0].cls) return line;
    return segs.map((s) => (s.cls ? <span key={s.at} className={s.cls}>{s.text}</span> : s.text));
  }
  // Cut the segments at the marks' edges, then wrap the pieces inside a mark.
  const out: React.ReactNode[] = [];
  let mi = 0;
  for (const s of segs) {
    let pos = s.at;
    const end = s.at + s.text.length;
    while (pos < end) {
      while (mi < marks.length && marks[mi].to <= pos) mi++;
      const m = marks[mi];
      const inMark = !!m && m.from <= pos;
      const stop = Math.min(end, !m ? end : inMark ? m.to : m.from);
      const text = line.slice(pos, stop);
      const piece = s.cls ? <span className={s.cls}>{text}</span> : text;
      out.push(
        inMark ? (
          <mark key={pos} className={m.current ? "find-hit cur" : "find-hit"}>
            {piece}
          </mark>
        ) : s.cls ? (
          <span key={pos} className={s.cls}>
            {text}
          </span>
        ) : (
          text
        ),
      );
      pos = stop;
    }
  }
  return out;
}
