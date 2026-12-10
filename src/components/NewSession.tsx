import clsx from "clsx";
import { Check, FolderGit2, GitBranch, LoaderCircle, Milestone, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { slug } from "../lib";
import { useQuery, useStore } from "../store";
import type { Family, Section } from "../types";

export interface NewSessionInput {
  /** Empty: the session is named after its first message, and its branch follows. */
  title: string;
  /** Prefix for the branch Buli names when there is no title yet (`<prefix>/session-xxxxxx`). */
  branchPrefix?: string;
  sectionId: string;
  workspace?: "worktree" | "local";
  /** Development spaces: "sdlc" goes through the phases, "fast" is a plain conversation. */
  flow?: Flow;
  branch?: string;
  base?: string;
  /** Sent as the first message once the session exists. */
  firstMessage?: string;
}

export type Flow = "sdlc" | "fast";
const flowKey = "buli.newSession.flow";

export function NewSession({
  family: initialFamily,
  families = [initialFamily],
  sections: allSections,
  defaultSection,
  initialTitle,
  firstMessage,
  editMessage,
  onCreate,
  onClose,
}: {
  family: Family;
  /** The project's spaces the session can go to; a picker shows when there are several. */
  families?: Family[];
  /** The sections of those spaces. */
  sections: Section[];
  defaultSection?: string;
  initialTitle?: string;
  firstMessage?: string;
  /** Show the first message in full and let the user change it (a session started from an issue). */
  editMessage?: boolean;
  /** Resolves once the session exists (a worktree can take a while); the dialog waits for it. */
  onCreate: (s: NewSessionInput) => void | Promise<void>;
  onClose: () => void;
}) {
  const { snap } = useStore();
  const [spaceId, setSpaceId] = useState(initialFamily.id);
  const family = families.find((f) => f.id === spaceId) ?? initialFamily;
  const sections = allSections.filter((s) => s.familyId === family.id);
  const dev = family.kind === "dev";
  const prefix = slug(snap.daemon.user || "buli", 16) || "buli";
  const [title, setTitle] = useState(initialTitle ?? "");
  const [message, setMessage] = useState(firstMessage ?? "");
  const [sectionId, setSectionId] = useState(defaultSection && sections.some((s) => s.id === defaultSection) ? defaultSection : (sections.find((s) => s.stage === "current") ?? sections[0])?.id);
  // Another space: its current release (or first section), and its own branches.
  const pickSpace = (id: string) => {
    setSpaceId(id);
    const mine = allSections.filter((s) => s.familyId === id);
    setSectionId((mine.find((s) => s.stage === "current") ?? mine[0])?.id);
    setBase("");
  };
  const [mode, setMode] = useState<"worktree" | "local">("worktree");
  // The last type chosen is the default next time.
  const [flow, setFlowState] = useState<Flow>(() => (localStorage.getItem(flowKey) === "fast" ? "fast" : "sdlc"));
  const setFlow = (f: Flow) => {
    setFlowState(f);
    localStorage.setItem(flowKey, f);
  };
  const [branch, setBranch] = useState("");
  const [branchTouched, setBranchTouched] = useState(false);
  const [base, setBase] = useState("");
  const [creating, setCreating] = useState(false);
  // A Development space can exist before its repository is chosen; sessions need one.
  const noRepo = dev && !family.repoPath;
  const git = useQuery<{ current: string; default: string; branches: string[] }>(dev && !noRepo ? "git.branches" : null, { spaceId: family.id }, { live: false });

  useEffect(() => {
    if (!branchTouched) setBranch(title.trim() ? `${prefix}/${slug(title)}` : "");
  }, [title, branchTouched, prefix]);
  useEffect(() => {
    if (git.data && !base) setBase(git.data.default);
  }, [git.data, base]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  // Without a title the branch can stay empty: Buli gives it a provisional name and renames it later.
  const canCreate = !!sectionId && !noRepo && (!dev || mode === "local" || !!branch.trim() || !title.trim());

  const submit = async () => {
    if (!canCreate || creating) return;
    setCreating(true);
    try {
      await onCreate({
        title: title.trim(),
        sectionId: sectionId!,
        firstMessage: editMessage ? message : firstMessage,
        ...(dev
          ? { flow, workspace: mode, branch: mode === "worktree" ? branch.trim() || undefined : undefined, base: mode === "worktree" ? base || undefined : undefined, branchPrefix: prefix }
          : {}),
      });
    } finally {
      // On success the dialog is already gone; on failure it stays, ready to try again.
      setCreating(false);
    }
  };

  const current = git.data?.current ?? "the current branch";

  return (
    <div className="overlay" onMouseDown={onClose}>
      <div
        className={clsx("dialog", editMessage && "tall")}
        role="dialog"
        aria-label="New session"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || (e.target as HTMLElement).tagName === "INPUT")) submit();
        }}
      >
        <div className="dlg-head">
          <span className="dlg-crumb">{family.name}</span>
          <span className="crumb-sep">/</span>
          New session
        </div>

        <input className="dlg-title" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What are you working on?" aria-label="Session title" />
        {!title.trim() && <div className="dlg-sub">Optional — Claude names the session after your first message.</div>}

        <div className="dlg-body">
          {editMessage ? (
            <label className="ns-field">
              <span>First message</span>
              <textarea rows={6} value={message} onChange={(e) => setMessage(e.target.value)} aria-label="First message" />
              <span className="ns-hint">Sent to Claude when the session starts. Edit it to add what you know.</span>
            </label>
          ) : (
            firstMessage && <div className="dlg-note">First message: “{firstMessage.length > 140 ? firstMessage.slice(0, 140) + "…" : firstMessage}”</div>
          )}
          <div className="dlg-row">
            {families.length > 1 && (
              <label className="ns-field" style={{ flex: 1 }}>
                <span>Space</span>
                <select value={family.id} onChange={(e) => pickSpace(e.target.value)} aria-label="Space">
                  {families.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="ns-field" style={{ flex: 1 }}>
              <span>{dev ? "Release" : "Section"}</span>
              <select value={sectionId} onChange={(e) => setSectionId(e.target.value)} aria-label={dev ? "Release" : "Section"}>
                {sections.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.stage ? `v${s.title}` : s.title}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {dev && (
            <>
              <div className="ns-field">
                <span>Session type</span>
                <div className="ns-types" role="radiogroup" aria-label="Session type">
                  <button className={clsx("ns-type", flow === "sdlc" && "on")} onClick={() => setFlow("sdlc")} role="radio" aria-checked={flow === "sdlc"}>
                    <span className="ns-type-head">
                      <Milestone size={14} strokeWidth={1.75} />
                      SDLC
                      {flow === "sdlc" && <Check size={13} className="ns-check" />}
                    </span>
                    <span className="ns-type-desc">Plan → Design → Build → Review → Summary, with your approval between phases.</span>
                  </button>
                  <button className={clsx("ns-type", flow === "fast" && "on")} onClick={() => setFlow("fast")} role="radio" aria-checked={flow === "fast"}>
                    <span className="ns-type-head">
                      <Zap size={14} strokeWidth={1.75} />
                      Fast track
                      {flow === "fast" && <Check size={13} className="ns-check" />}
                    </span>
                    <span className="ns-type-desc">A plain chat with Claude in the code. No phases, nothing to approve.</span>
                  </button>
                </div>
              </div>

              <div className="ns-field">
                <span>Where should the agent work?</span>
                <div className="ns-types">
                  <button className={clsx("ns-type", mode === "worktree" && "on")} onClick={() => setMode("worktree")} aria-pressed={mode === "worktree"}>
                    <span className="ns-type-head">
                      <FolderGit2 size={14} strokeWidth={1.75} />
                      New worktree
                      {mode === "worktree" && <Check size={13} className="ns-check" />}
                    </span>
                    <span className="ns-type-desc">Isolated checkout on a new branch. Run several sessions in parallel without conflicts.</span>
                  </button>
                  <button className={clsx("ns-type", mode === "local" && "on")} onClick={() => setMode("local")} aria-pressed={mode === "local"}>
                    <span className="ns-type-head">
                      <GitBranch size={14} strokeWidth={1.75} />
                      Current branch
                      {mode === "local" && <Check size={13} className="ns-check" />}
                    </span>
                    <span className="ns-type-desc">
                      Works directly in your checkout on <code>{current}</code>. Changes show up in your editor right away.
                    </span>
                  </button>
                </div>
              </div>

              {mode === "worktree" ? (
                <div className="dlg-row">
                  <label className="ns-field" style={{ flex: 1 }}>
                    <span>Branch</span>
                    <input
                      className="mono-input"
                      value={branch}
                      aria-label="Branch"
                      onChange={(e) => {
                        setBranch(e.target.value);
                        setBranchTouched(true);
                      }}
                      placeholder={title.trim() ? `${prefix}/my-feature` : "Named after your first message"}
                    />
                  </label>
                  <label className="ns-field" style={{ width: 150 }}>
                    <span>From</span>
                    <select className="mono-input" value={base} onChange={(e) => setBase(e.target.value)} aria-label="Base branch">
                      {(git.data?.branches ?? [base || "main"]).map((b) => (
                        <option key={b}>{b}</option>
                      ))}
                    </select>
                  </label>
                </div>
              ) : (
                <div className="dlg-note">Only one session at a time should use the current branch — parallel agents would edit the same files.</div>
              )}
              {noRepo && <div className="dlg-note err">This space has no repository yet. Add one in Space settings to start a session.</div>}
              {git.error && <div className="dlg-note err">{git.error}</div>}
            </>
          )}
        </div>

        <div className="dlg-foot">
          {dev && (
            <span className="dlg-hint">
              {family.repo ?? "repo"} · {mode === "worktree" ? `.worktrees/${slug(branch.split("/").pop() ?? "", 48) || "session-…"}` : "working copy"}
            </span>
          )}
          <span className="spacer" />
          <button className="btn sm" onClick={onClose}>
            Cancel
          </button>
          <button className="btn sm primary" disabled={!canCreate || creating} onClick={submit} aria-busy={creating}>
            {creating ? (
              <>
                <LoaderCircle size={12} strokeWidth={2} className="spin" /> {dev && mode === "worktree" ? "Creating worktree…" : "Creating…"}
              </>
            ) : (
              <>
                Create session <kbd style={{ color: "inherit", opacity: 0.6, marginLeft: 2 }}>↵</kbd>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
