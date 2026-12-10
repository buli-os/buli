import clsx from "clsx";
import { Check, FolderOpen, GitBranch, MessageSquare } from "lucide-react";
import { useEffect, useState } from "react";
import { isTauri, pickFolder } from "../api";
import type { Family } from "../types";
import { ProjectMark } from "./Sidebar";

export interface NewProjectInput {
  name: string;
  org?: string;
  repoPath?: string;
  spaces: { name: string; kind: Family["kind"]; icon?: string }[];
}

const starters: { id: string; label: string; desc: string; spaces: NewProjectInput["spaces"] }[] = [
  { id: "app", label: "One app", desc: "A single Development space for the repo.", spaces: [{ name: "App", kind: "dev", icon: "code" }] },
  {
    id: "product",
    label: "Product",
    desc: "App, plus Strategy for the non-code work.",
    spaces: [
      { name: "App", kind: "dev", icon: "code" },
      { name: "Strategy", kind: "general", icon: "idea" },
    ],
  },
  { id: "notes", label: "No code", desc: "One General space. Add Development spaces later.", spaces: [{ name: "Notes", kind: "general", icon: "book" }] },
];

export function NewProject({ onCreate, onClose, first }: { onCreate: (p: NewProjectInput) => void; onClose?: () => void; first?: boolean }) {
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [org, setOrg] = useState("");
  const [starter, setStarter] = useState("app");
  const chosen = starters.find((s) => s.id === starter)!;
  const hasCode = chosen.spaces.some((s) => s.kind === "dev");

  useEffect(() => {
    if (!onClose) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  const valid = !!name.trim();
  const submit = () => {
    if (!valid) return;
    onCreate({ name: name.trim(), org: org.trim() || undefined, repoPath: hasCode ? repo.trim() || undefined : undefined, spaces: chosen.spaces });
  };

  const body = (
    <div className="dialog" role="dialog" aria-label="New project" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT" && submit()}>
      <div className="dlg-head">{first ? "Welcome to Buli — create your first project" : "New project"}</div>
      <div className="np-title">
        <ProjectMark name={name || "?"} />
        <input className="dlg-title" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Project name" aria-label="Project name" />
      </div>

      <div className="dlg-body">
        <div className="ns-field">
          <span>Start with</span>
          <div className="np-starters">
            {starters.map((s) => (
              <button key={s.id} className={clsx("ns-type", starter === s.id && "on")} onClick={() => setStarter(s.id)} aria-pressed={starter === s.id}>
                <span className="ns-type-head">
                  {s.label}
                  {starter === s.id && <Check size={13} className="ns-check" />}
                </span>
                <span className="ns-type-desc">{s.desc}</span>
                <span className="np-spaces">
                  {s.spaces.map((sp) => (
                    <span key={sp.name}>
                      {sp.kind === "dev" ? <GitBranch size={11} /> : <MessageSquare size={11} />}
                      {sp.name}
                    </span>
                  ))}
                </span>
              </button>
            ))}
          </div>
        </div>

        {hasCode && (
          <label className="ns-field">
            <span>
              Repository folder <em className="ns-opt">optional</em>
            </span>
            <div className="ns-inline">
              <input className="mono-input" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="~/code/my-repo" aria-label="Repository folder" />
              {isTauri() && (
                <button
                  className="btn sm"
                  type="button"
                  onClick={async () => {
                    const p = await pickFolder();
                    if (p) setRepo(p);
                  }}
                >
                  <FolderOpen size={12} /> Browse
                </button>
              )}
            </div>
            <span className="ns-hint">An existing local git repository, used by the spaces above. Leave it empty to add one later — each space can point to its own repository. Buli never moves or deletes it.</span>
          </label>
        )}
        <label className="ns-field">
          <span>
            Organisation <em className="ns-opt">optional</em>
          </span>
          <input className="mono-input" value={org} onChange={(e) => setOrg(e.target.value)} placeholder="github.com/your-org" aria-label="Organisation" />
        </label>
      </div>

      <div className="dlg-foot">
        <span className="dlg-hint" style={{ fontFamily: "var(--font)" }}>
          Each project has its own spaces, repositories and sessions.
        </span>
        <span className="spacer" />
        {onClose && (
          <button className="btn sm" onClick={onClose}>
            Cancel
          </button>
        )}
        <button className="btn sm primary" disabled={!valid} onClick={submit}>
          Create project
        </button>
      </div>
    </div>
  );

  return (
    <div className={clsx("overlay", first && "overlay-solid")} onMouseDown={onClose}>
      {body}
    </div>
  );
}
