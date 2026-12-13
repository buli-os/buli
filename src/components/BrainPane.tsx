import clsx from "clsx";
import { Brain, FileText, FolderOpen, MessageCircleQuestion, Plus, Sparkles, Trash2, Undo2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { rpc } from "../api";
import { brainModes, onOpenBrain, takeBrainTarget, type BrainConfig, type BrainDiff, type BrainFile, type BrainUpdate } from "../brain";
import { ago } from "../lib";
import { useQuery, useStore } from "../store";
import { DiffLines } from "./DiffLines";

const sourceLabel: Record<BrainUpdate["source"], string> = { session: "After a session", complete: "Completed", user: "By hand", cleanup: "Clean up" };

/** Settings → Brain: a project's brain in full — how it is kept, its files, and every change. */
export function BrainPane({ currentProject, onInterview }: { currentProject: string; onInterview: () => void }) {
  const { snap, act } = useStore();
  const [projectId, setProjectId] = useState(currentProject);
  const [selected, setSelected] = useState("BRAIN.md");
  const [amending, setAmending] = useState<string>();
  /** Unsaved text, by file. */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [newPath, setNewPath] = useState<string | null>(null);

  const brain = useQuery<{ dir: string; config: BrainConfig; files: BrainFile[] }>("brain.get", { projectId });
  const updates = useQuery<BrainUpdate[]>("brain.updates", { projectId });
  const project = snap.projects.find((p) => p.id === projectId);

  const target = useCallback(() => {
    const t = takeBrainTarget();
    if (!t) return;
    setProjectId(t.projectId);
    if (t.path) setSelected(t.path);
    setAmending(t.updateId);
  }, []);
  useEffect(() => {
    target();
    return onOpenBrain(target);
  }, [target]);

  const files = brain.data?.files ?? [];
  const file = files.find((f) => f.path === selected) ?? files[0];
  const path = file?.path ?? selected;
  const text = drafts[path] ?? file?.content ?? "";
  const dirty = drafts[path] !== undefined && drafts[path] !== file?.content;
  const config = brain.data?.config;

  const save = async () => {
    if (!dirty) return;
    const ok = await act(rpc("brain.write", { projectId, path, content: text, updateId: amending }).then(() => true), `${path} saved`);
    if (!ok) return;
    setDrafts(({ [path]: _, ...rest }) => rest);
    setAmending(undefined);
    brain.reload();
    updates.reload();
  };
  const create = async () => {
    const raw = (newPath ?? "").trim().replace(/^\/+/, "");
    if (!raw) return setNewPath(null);
    const p = raw.endsWith(".md") ? raw : `${raw.includes("/") ? raw : `topics/${raw}`}.md`;
    const title = p.split("/").pop()!.replace(/\.md$/, "").replace(/[-_]/g, " ");
    const ok = await act(rpc("brain.write", { projectId, path: p, content: `# ${title.charAt(0).toUpperCase()}${title.slice(1)}\n\n` }).then(() => true), `${p} added`);
    if (!ok) return;
    setNewPath(null);
    setSelected(p);
    brain.reload();
    updates.reload();
  };
  const remove = async () => {
    const ok = await act(rpc("brain.delete", { projectId, path }).then(() => true), `${path} deleted`);
    if (!ok) return;
    setSelected("BRAIN.md");
    brain.reload();
    updates.reload();
  };
  const setConfig = (patch: Partial<BrainConfig>) => act(rpc("brain.config", { projectId, ...patch })).then(() => brain.reload());

  return (
    <div className="st-pane wide">
      <header className="st-head">
        <h2>Brain</h2>
        <p>What Claude knows about a project across sessions: a few Markdown files every session reads. Claude updates them after a conversation when something is worth keeping; you can change anything here.</p>
      </header>

      <div className="st-toolbar brain-bar">
        {snap.projects.length > 1 && (
          <select className="is-select" aria-label="Project" value={projectId} onChange={(e) => (setProjectId(e.target.value), setSelected("BRAIN.md"), setDrafts({}), setAmending(undefined))}>
            {snap.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
        <span className="grow" />
        {projectId === currentProject && (
          <button className="btn sm" onClick={onInterview} title="Start a session where Claude asks you about the project">
            <MessageCircleQuestion size={12} /> Interview me
          </button>
        )}
        <button className="btn sm" disabled={!files.length} onClick={() => act(rpc("brain.cleanup", { projectId }), "Claude is tidying the brain…")} title="Merge duplicates, drop what is stale, keep BRAIN.md short">
          <Sparkles size={12} /> Clean up
        </button>
        {brain.data?.dir && (
          <button className="btn sm" onClick={() => act(rpc("files.reveal", { abs: brain.data!.dir }))}>
            <FolderOpen size={12} /> Show in Finder
          </button>
        )}
      </div>

      {config && (
        <div className="brain-modes" role="radiogroup" aria-label={`How the brain of ${project?.name ?? "this project"} is kept`}>
          {brainModes.map((m) => (
            <button key={m.id} role="radio" aria-checked={config.mode === m.id} className={clsx("perm-pick", config.mode === m.id && "on")} onClick={() => setConfig({ mode: m.id })}>
              <b>{m.name}</b>
              <span>{m.long}</span>
            </button>
          ))}
        </div>
      )}
      {config?.mode === "auto" && (
        <label className="brain-delay">
          Update after
          <select className="is-select" aria-label="Quiet time before an update" value={config.delayMin} onChange={(e) => setConfig({ delayMin: Number(e.target.value) })}>
            {[1, 3, 5, 10, 20, 30, 60].map((n) => (
              <option key={n} value={n}>
                {n} min
              </option>
            ))}
          </select>
          without a new message
        </label>
      )}

      <div className="brain-ed" aria-label="Brain files">
        <nav className="brain-files">
          {files.map((f) => (
            <button key={f.path} className={clsx("nav", f.path === path && "active")} onClick={() => setSelected(f.path)} title={f.path}>
              {f.path === "BRAIN.md" ? <Brain size={13} strokeWidth={1.75} /> : <FileText size={13} strokeWidth={1.75} />}
              <span className="grow">{f.path}</span>
              {drafts[f.path] !== undefined && drafts[f.path] !== f.content && <i className="dot" aria-label="unsaved" />}
            </button>
          ))}
          {newPath === null ? (
            <button className="nav brain-new" onClick={() => setNewPath("")}>
              <Plus size={13} /> New file
            </button>
          ) : (
            <input
              className="st-input brain-new-input"
              autoFocus
              placeholder="topics/pricing.md"
              value={newPath}
              onChange={(e) => setNewPath(e.target.value)}
              onBlur={() => !newPath.trim() && setNewPath(null)}
              onKeyDown={(e) => {
                if (e.key === "Enter") create();
                if (e.key === "Escape") (e.stopPropagation(), setNewPath(null));
              }}
            />
          )}
        </nav>
        <div className="brain-doc">
          <div className="brain-doc-bar">
            <span className="p">{path}</span>
            {amending && <span className="brain-amend">Editing a change made after a session</span>}
            <span className="grow" />
            {path !== "BRAIN.md" && file && (
              <button className="icon-btn" title={`Delete ${path}`} aria-label={`Delete ${path}`} onClick={remove}>
                <Trash2 size={13} />
              </button>
            )}
            <button className="btn sm primary" disabled={!dirty} onClick={save}>
              Save <kbd>⌘S</kbd>
            </button>
          </div>
          <textarea
            className="brain-text"
            aria-label={`Content of ${path}`}
            spellCheck={false}
            value={text}
            disabled={!file}
            onChange={(e) => setDrafts((d) => ({ ...d, [path]: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === "s" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                save();
              }
            }}
          />
          {path === "BRAIN.md" && <p className="rules-p">Read in full at the start of every session: keep it short and point to the other files.</p>}
        </div>
      </div>

      <div className="st-sub">
        <h3>History</h3>
        {!updates.data?.length ? (
          <p>No change yet.</p>
        ) : (
          <div className="proj-list brain-hist">
            {updates.data.map((u) => (
              <HistoryRow key={u.id} u={u} onChanged={() => (brain.reload(), updates.reload())} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function HistoryRow({ u, onChanged }: { u: BrainUpdate; onChanged: () => void }) {
  const { act } = useStore();
  const [open, setOpen] = useState(false);
  const diff = useQuery<BrainDiff>(open ? "brain.diff" : null, { id: u.id }, { live: false });
  return (
    <div className={clsx("bh-row", u.status)}>
      <button className="bh-main" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="bh-sum">{u.summary}</span>
        <span className="bh-meta">
          {[sourceLabel[u.source], u.sessionTitle, u.files.map((f) => f.path).join(", "), ago(u.createdAt), u.status !== "applied" ? u.status : null].filter(Boolean).join(" · ")}
        </span>
      </button>
      {u.status === "applied" && (
        <button className="btn sm" onClick={() => act(rpc("brain.revert", { id: u.id }), "Change reverted").then(onChanged)}>
          <Undo2 size={12} /> Revert
        </button>
      )}
      {open && (
        <div className="bh-diff">
          {diff.data?.files.map((f) => (
            <div key={f.path} className="bp-file">
              <div className="bp-path">{f.path}</div>
              <div className="diff-lines">
                <DiffLines lines={f.lines.filter((l) => l.k !== "h")} />
              </div>
            </div>
          )) ?? <div className="bp-loading">Loading…</div>}
        </div>
      )}
    </div>
  );
}
