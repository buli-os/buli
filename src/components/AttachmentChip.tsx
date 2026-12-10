import clsx from "clsx";
import { File as FileIcon, Folder, Image, X } from "lucide-react";
import { formatBytes, splitName } from "../lib";
import type { Attachment } from "../types";

interface Props {
  a: Pick<Attachment, "name" | "kind" | "size"> & { path?: string };
  /** Shows a remove button (composer). */
  onRemove?: () => void;
  /** Makes the chip a button (transcript: reveal in Finder). */
  onOpen?: () => void;
  uploading?: boolean;
  missing?: boolean;
  flash?: boolean;
  /** Smaller variant used inside a sent message. */
  compact?: boolean;
}

/** One attached file. Always one line: only the name shrinks, cut in the middle so the extension stays visible. */
export function AttachmentChip({ a, onRemove, onOpen, uploading, missing, flash, compact }: Props) {
  const [head, tail] = splitName(a.name);
  const Icon = a.kind === "folder" ? Folder : a.kind === "image" ? Image : FileIcon;
  const meta = a.kind === "folder" ? "folder" : a.size != null ? formatBytes(a.size) : undefined;
  const title = missing ? "This file no longer exists" : a.path ?? a.name;
  const body = (
    <>
      {uploading ? <span className="chip-spin" aria-hidden /> : <Icon size={compact ? 13 : 14} className="chip-icon" aria-hidden />}
      <span className="chip-name">
        <span className="chip-head">{head}</span>
        {tail && <span className="chip-tail">{tail}</span>}
      </span>
      {!compact && !uploading && meta && <span className="chip-meta">{meta}</span>}
    </>
  );
  const cls = clsx("chip", compact && "compact", uploading && "uploading", missing && "missing", flash && "flash", onOpen && "link");
  if (onOpen)
    return (
      <button type="button" className={cls} title={title} onClick={onOpen} aria-label={a.name}>
        {body}
      </button>
    );
  return (
    <span className={cls} title={title} data-kind={a.kind}>
      {body}
      {onRemove && (
        <button type="button" className="chip-x" aria-label={`Remove ${a.name}`} onClick={onRemove}>
          <X size={12} />
        </button>
      )}
    </span>
  );
}
