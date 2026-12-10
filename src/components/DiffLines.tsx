import clsx from "clsx";
import type { DiffLine } from "../types";

/** Unified diff lines as the daemon returns them (`git::parse_diff`). Shared by the session panel and Git Tree. */
export function DiffLines({ lines }: { lines: DiffLine[] }) {
  return (
    <>
      {lines.map((l, i) => (
        <div key={i} className={clsx("dl", l.k)}>
          <span className="n">{l.k === "d" || (l.k === "h" && l.n === undefined) ? "" : l.n}</span>
          <span className="s">{l.k === "a" ? "+" : l.k === "d" ? "−" : ""}</span>
          {l.s}
        </div>
      ))}
    </>
  );
}
