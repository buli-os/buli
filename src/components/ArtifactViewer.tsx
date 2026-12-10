import clsx from "clsx";
import { Check, Code2, Eye, FileText, Layers, LayoutTemplate, Maximize2, MessageSquare, Minimize2, Monitor, PanelLeft, Smartphone, Tablet, X } from "lucide-react";
import { useEffect, useState } from "react";
import { rpc } from "../api";
import { relTime } from "../lib";
import { useStore } from "../store";
import type { Artifact, ArtifactStatus } from "../types";
import { Markdown } from "./Markdown";

type Group = "Screens" | "States" | "Docs";
const groupIcon: Record<Group, typeof Layers> = { Screens: LayoutTemplate, States: Layers, Docs: FileText };
const groupOrder: Group[] = ["Screens", "States", "Docs"];
const statusLabel: Record<ArtifactStatus, string> = { draft: "Draft", changes: "Changes requested", approved: "Approved" };
const devices = [
  { id: "desktop", icon: Monitor, w: undefined, label: "Desktop" },
  { id: "tablet", icon: Tablet, w: 820, label: "Tablet" },
  { id: "mobile", icon: Smartphone, w: 390, label: "Mobile" },
] as const;

const groupOf = (a: Artifact): Group => (a.kind !== "design" ? "Docs" : ((a.group as Group) ?? "Screens"));

interface Props {
  artifacts: Artifact[];
  selectedId?: string;
  onSelect: (id: string) => void;
  expanded: boolean;
  onToggleExpand: () => void;
  onDiscuss: (text: string) => void;
  readOnly?: boolean;
  /** Set when the viewer was opened from the conversation: shows a close button. */
  onClose?: () => void;
}

/** Design-phase viewer: mockups and docs grouped in a list, with versions, device widths and approval. */
export function ArtifactViewer({ artifacts, selectedId, onSelect, expanded, onToggleExpand, onDiscuss, readOnly, onClose }: Props) {
  const { act } = useStore();
  const [listOpen, setListOpen] = useState(true);
  const [mode, setMode] = useState<"preview" | "code">("preview");
  const [device, setDevice] = useState<(typeof devices)[number]["id"]>("desktop");
  const [changing, setChanging] = useState<string | null>(null);
  const a = artifacts.find((x) => x.id === selectedId) ?? artifacts.find((x) => x.kind === "design") ?? artifacts[0];
  const [vIdx, setVIdx] = useState(a ? a.versions.length - 1 : 0);

  useEffect(() => {
    if (a) setVIdx(a.versions.length - 1);
    setChanging(null);
  }, [a?.id, a?.versions.length]);

  useEffect(() => {
    if (!expanded) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && onToggleExpand();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [expanded, onToggleExpand]);

  if (!a) {
    return (
      <div className="viewer">
        <div className="viewer-empty">
          <LayoutTemplate size={18} strokeWidth={1.5} />
          <b>No artifacts yet</b>
          Mockups, states and the spec Claude produces in Design show up here, side by side with the conversation.
          <button className="btn sm" onClick={() => onDiscuss("Mock up the main screen for this feature, plus its empty and loading states.")}>
            Ask for a first mockup
          </button>
        </div>
      </div>
    );
  }

  const ver = a.versions[Math.min(vIdx, a.versions.length - 1)];
  const isDoc = a.kind !== "design";
  const w = devices.find((d) => d.id === device)?.w;
  const ref = `“${a.title}” v${ver.v}`;
  const setStatus = (status: ArtifactStatus, note?: string) => act(rpc("artifact.setStatus", { id: a.id, status, note }));

  const body = (
    <div className={clsx("viewer", expanded && "full")} aria-label="Artifacts">
      <div className="vw-head">
        <button className={clsx("icon-btn", listOpen && "on")} onClick={() => setListOpen((o) => !o)} title="Artifact list" aria-label="Toggle artifact list" aria-pressed={listOpen}>
          <PanelLeft size={15} strokeWidth={1.75} />
        </button>
        <span className="vw-title">{a.title}</span>
        {a.versions.length > 1 ? (
          <span className="vw-versions" role="tablist" aria-label="Versions">
            {a.versions.map((v, i) => (
              <button key={v.v} role="tab" aria-selected={i === vIdx} className={clsx(i === vIdx && "on")} onClick={() => setVIdx(i)}>
                v{v.v}
              </button>
            ))}
          </span>
        ) : (
          <span className="vw-v">v{ver.v}</span>
        )}
        <span className={clsx("vw-status", a.status)}>{statusLabel[a.status]}</span>
        <span className="spacer" />
        <span className="seg">
          <button className={clsx(mode === "preview" && "on")} onClick={() => setMode("preview")} title="Preview" aria-label="Preview" aria-pressed={mode === "preview"}>
            <Eye size={13} strokeWidth={1.75} />
          </button>
          <button className={clsx(mode === "code" && "on")} onClick={() => setMode("code")} title="Source" aria-label="Source" aria-pressed={mode === "code"}>
            <Code2 size={13} strokeWidth={1.75} />
          </button>
        </span>
        {!isDoc && mode === "preview" && (
          <span className="seg">
            {devices.map((d) => (
              <button key={d.id} className={clsx(device === d.id && "on")} onClick={() => setDevice(d.id)} title={d.label} aria-label={d.label} aria-pressed={device === d.id}>
                <d.icon size={13} strokeWidth={1.75} />
              </button>
            ))}
          </span>
        )}
        <button className="icon-btn" onClick={onToggleExpand} title={expanded ? "Exit full screen  esc" : "Full screen"} aria-label={expanded ? "Exit full screen" : "Full screen"}>
          {expanded ? <Minimize2 size={14} strokeWidth={1.75} /> : <Maximize2 size={14} strokeWidth={1.75} />}
        </button>
        {onClose && !expanded && (
          <button className="icon-btn" onClick={onClose} title="Close" aria-label="Close document">
            <X size={15} strokeWidth={1.75} />
          </button>
        )}
      </div>

      <div className="vw-body">
        {listOpen && (
          <nav className="vw-list" aria-label="Artifact list">
            {groupOrder.map((g) => {
              const items = artifacts.filter((x) => groupOf(x) === g);
              if (!items.length) return null;
              const I = groupIcon[g];
              return (
                <div key={g}>
                  <div className="vw-group">{g}</div>
                  {items.map((x) => (
                    <button key={x.id} className={clsx("vw-item", x.id === a.id && "on")} onClick={() => onSelect(x.id)}>
                      <I size={13} strokeWidth={1.75} />
                      <span className="grow">{x.title}</span>
                      <span className="vw-item-v">v{x.versions[x.versions.length - 1]?.v}</span>
                      <span className={clsx("vw-dot", x.status)} title={statusLabel[x.status]} />
                    </button>
                  ))}
                </div>
              );
            })}
          </nav>
        )}

        <div className="vw-stage">
          {mode === "code" ? (
            <pre className="vw-code">{ver.content.trim()}</pre>
          ) : ver.format === "md" ? (
            <div className="vw-frame vw-doc">
              <Markdown text={ver.content} />
            </div>
          ) : (
            <div className={clsx("vw-frame", w && "device")} style={w ? { width: w } : undefined}>
              {/* sandbox="" : no scripts, no same-origin, no navigation. */}
              <iframe key={`${a.id}-${ver.v}`} title={a.title} srcDoc={ver.content} sandbox="" />
            </div>
          )}
        </div>
      </div>

      {changing !== null ? (
        <div className="vw-foot">
          <input
            className="gate-input"
            autoFocus
            value={changing}
            aria-label="Requested changes"
            placeholder={`What should change in ${a.title}?`}
            onChange={(e) => setChanging(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setChanging(null);
              if (e.key === "Enter" && changing.trim()) {
                setStatus("changes", changing.trim());
                setChanging(null);
              }
            }}
          />
          <button className="btn sm" onClick={() => setChanging(null)}>
            Cancel
          </button>
          <button
            className="btn sm primary"
            disabled={!changing.trim()}
            onClick={() => {
              setStatus("changes", changing.trim());
              setChanging(null);
            }}
          >
            Send to Claude
          </button>
        </div>
      ) : (
        <div className="vw-foot">
          <span className="vw-note">
            <b>v{ver.v}</b> {ver.note ?? ""} <span className="muted">· {relTime(ver.at)}</span>
          </span>
          <span className="spacer" />
          <button className="btn sm" onClick={() => onDiscuss(`About ${ref}: `)}>
            <MessageSquare size={12} strokeWidth={1.75} /> Discuss
          </button>
          {!readOnly && !isDoc && a.status !== "approved" && (
            <>
              <button className="btn sm" onClick={() => setChanging("")}>
                Request changes
              </button>
              <button className="btn sm primary" onClick={() => setStatus("approved")}>
                <Check size={12} strokeWidth={2} /> Approve
              </button>
            </>
          )}
          {a.status === "approved" && (
            <span className="vw-approved">
              <Check size={12} strokeWidth={2} /> Approved
            </span>
          )}
        </div>
      )}
    </div>
  );

  return expanded ? <div className="vw-overlay">{body}</div> : body;
}
