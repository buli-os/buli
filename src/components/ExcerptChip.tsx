import { FileCode2, X } from "lucide-react";
import type { Excerpt } from "../types";

export const excerptLabel = (e: Excerpt) => `${e.path.split("/").pop()} ${e.from === e.to ? e.from : `${e.from}–${e.to}`}`;

/** `file.ts 28–31`: code selected in the IDE, in a message or waiting in the composer. */
export function ExcerptChip({ e, onRemove }: { e: Excerpt; onRemove?: () => void }) {
  return (
    <span className="excerpt" title={`${e.path}:${e.from}${e.to > e.from ? `-${e.to}` : ""}\n\n${e.text}`}>
      <FileCode2 size={12} strokeWidth={1.75} />
      <span className="excerpt-l">{excerptLabel(e)}</span>
      {onRemove && (
        <button className="excerpt-x" aria-label={`Remove ${excerptLabel(e)}`} onClick={onRemove}>
          <X size={11} />
        </button>
      )}
    </span>
  );
}
