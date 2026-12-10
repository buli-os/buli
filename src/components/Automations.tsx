import clsx from "clsx";
import { ArrowUpRight, Bell, BellDot, Check, Clock, FolderGit2, GitBranch, Pencil, Play, Plus, Trash2, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { rpc } from "../api";
import { days, defaultSchedule, describe, nextRuns, templates } from "../automations";
import { dateLabel, duration } from "../lib";
import { useStore } from "../store";
import { models, type Automation, type AutomationRun, type Family, type Schedule, type Section } from "../types";

const statusLabel: Record<AutomationRun["status"], string> = { success: "Done", attention: "Needs you", failed: "Failed", running: "Running" };
const modelName = (id: string) => models.find((m) => m.id === id)?.name ?? id;

/** Scheduled prompts for a space. The daemon fires them, so they run with the window closed. */
export function Automations({ family, sections, onOpenSession }: { family: Family; sections: Section[]; onOpenSession: (id: string) => void }) {
  const { snap, act } = useStore();
  const automations = snap.automations.filter((a) => a.familyId === family.id);
  const [selId, setSelId] = useState<string>();
  const [dialog, setDialog] = useState<{ edit?: Automation } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const sel = automations.find((a) => a.id === selId) ?? automations[0];
  useEffect(() => setConfirmDelete(false), [sel?.id]);

  return (
    <section className="autos" aria-label="Automations">
      <div className="au-list">
        <header className="ib-head" data-tauri-drag-region>
          <h2>Automations</h2>
          <span className="ib-count">{family.name}</span>
          <span className="spacer" />
          <button className="btn sm primary" onClick={() => setDialog({})}>
            <Plus size={12} /> New
          </button>
        </header>
        <div className="au-rows">
          {automations.map((a) => {
            const last = a.runs[0];
            return (
              <div key={a.id} role="button" tabIndex={0} className={clsx("au-row", a.id === sel?.id && "on", !a.enabled && "off")} onClick={() => setSelId(a.id)} onKeyDown={(e) => e.key === "Enter" && setSelId(a.id)}>
                <span className="au-ic">
                  <Zap size={13} strokeWidth={1.75} />
                </span>
                <span className="ib-main">
                  <span className="ib-top">
                    <span className="ib-title">{a.name}</span>
                    {last && <span className={clsx("au-last", last.status)} title={`Last run: ${statusLabel[last.status]}`} />}
                  </span>
                  <span className="ib-ask">{describe(a.schedule)}</span>
                  <span className="ib-meta">{a.enabled && a.nextRunAt ? `Next · ${dateLabel(a.nextRunAt)}` : "Paused"}</span>
                </span>
                <button
                  className={clsx("switch", a.enabled && "on")}
                  role="switch"
                  aria-checked={a.enabled}
                  aria-label={`${a.name} enabled`}
                  onClick={(e) => {
                    e.stopPropagation();
                    act(rpc("automation.toggle", { id: a.id }));
                  }}
                >
                  <i />
                </button>
              </div>
            );
          })}
          {automations.length === 0 && (
            <div className="ib-zero">
              <Zap size={18} style={{ color: "var(--fg-4)" }} />
              <b>No automations in {family.name}</b>
              Schedule a prompt to run on its own — a nightly test run, a weekly digest…
              <button className="btn sm" style={{ marginTop: 10 }} onClick={() => setDialog({})}>
                Create one
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="ib-detail">
        {sel ? (
          <div className="ib-d">
            <header className="ib-d-head">
              <span className="ib-kind">
                <Zap size={13} strokeWidth={1.75} /> Automation · {family.name}
              </span>
              <h3>{sel.name}</h3>
              <div className="au-actions">
                <button className="btn sm primary" onClick={() => act(rpc("automation.run", { id: sel.id }), "Run started")} disabled={sel.runs[0]?.status === "running"}>
                  <Play size={11} fill="currentColor" /> {sel.runs[0]?.status === "running" ? "Running…" : "Run now"}
                </button>
                <button className="btn sm" onClick={() => setDialog({ edit: sel })}>
                  <Pencil size={12} /> Edit
                </button>
                <button className="btn sm" onClick={() => act(rpc("automation.toggle", { id: sel.id }))}>
                  {sel.enabled ? "Pause" : "Resume"}
                </button>
                <span className="spacer" />
                {confirmDelete ? (
                  <button className="btn sm danger-btn" onClick={() => act(rpc("automation.delete", { id: sel.id }), "Automation deleted")} onBlur={() => setConfirmDelete(false)}>
                    Confirm delete
                  </button>
                ) : (
                  <button className="icon-btn danger" title="Delete automation" aria-label="Delete automation" onClick={() => setConfirmDelete(true)}>
                    <Trash2 size={14} strokeWidth={1.75} />
                  </button>
                )}
              </div>
            </header>

            <div className="ib-d-body">
              <div className="ib-quote au-prompt">
                <p>{sel.prompt}</p>
              </div>
              <dl className="au-props">
                <dt>Schedule</dt>
                <dd>
                  <Clock size={13} /> {describe(sel.schedule)}
                </dd>
                <dt>Next run</dt>
                <dd>{sel.enabled && sel.nextRunAt ? dateLabel(sel.nextRunAt) : "Paused"}</dd>
                {family.kind === "dev" && (
                  <>
                    <dt>Runs in</dt>
                    <dd>
                      {sel.workspace === "local" ? <GitBranch size={13} /> : <FolderGit2 size={13} />}
                      {sel.workspace === "local" ? "Current branch" : "A fresh worktree each run"}
                    </dd>
                  </>
                )}
                <dt>{family.kind === "dev" ? "Release" : "Section"}</dt>
                <dd>{(() => { const s = sections.find((x) => x.id === sel.sectionId); return s ? (s.stage ? `v${s.title}` : s.title) : "First available"; })()}</dd>
                <dt>Model</dt>
                <dd>{modelName(sel.model)}</dd>
                <dt>Notify</dt>
                <dd>
                  {sel.notify === "attention" ? <BellDot size={13} /> : <Bell size={13} />}
                  {sel.notify === "attention" ? "Only when a run needs me" : "After every run"}
                </dd>
              </dl>

              <div>
                <div className="starters-label">History</div>
                {sel.runs.length === 0 ? (
                  <div className="au-none">No runs yet.</div>
                ) : (
                  <div className="au-runs">
                    {sel.runs.map((r) => (
                      <div key={r.id} className="au-run">
                        <span className={clsx("au-badge", r.status)}>
                          {r.status === "running" && <span className="spin-dot" />}
                          {statusLabel[r.status]}
                        </span>
                        <span className="au-run-text">{r.summary}</span>
                        <span className="au-run-meta">
                          {dateLabel(r.startedAt)}
                          {r.endedAt ? ` · ${duration(r.endedAt - r.startedAt)}` : ""}
                          {r.sessionId && snap.sessions.some((s) => s.id === r.sessionId) && (
                            <button className="au-open" onClick={() => onOpenSession(r.sessionId!)} title="Open the session of this run" aria-label="Open the session of this run">
                              <ArrowUpRight size={12} />
                            </button>
                          )}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="ib-zero big">
            <Clock size={22} strokeWidth={1.5} />
            <b>Scheduled work for {family.name}</b>
            Each run starts a session with your prompt, on its own.
          </div>
        )}
      </div>

      {dialog && (
        <AutomationDialog
          family={family}
          sections={sections.filter((s) => s.stage !== "shipped")}
          initial={dialog.edit}
          onClose={() => setDialog(null)}
          onSave={async (input) => {
            const r = await act(rpc<{ id: string }>("automation.save", { ...input, id: dialog.edit?.id, familyId: family.id }), dialog.edit ? "Automation saved" : `“${input.name}” scheduled`);
            if (r) {
              setDialog(null);
              setSelId(r.id);
            }
          }}
        />
      )}
    </section>
  );
}

const kinds: { id: Schedule["kind"]; label: string }[] = [
  { id: "hourly", label: "Hourly" },
  { id: "daily", label: "Daily" },
  { id: "weekdays", label: "Weekdays" },
  { id: "weekly", label: "Weekly" },
  { id: "cron", label: "Cron" },
];

interface AutomationInput {
  name: string;
  prompt: string;
  schedule: Schedule;
  sectionId?: string;
  workspace?: "worktree" | "local";
  model: string;
  notify: Automation["notify"];
}

function AutomationDialog({ family, sections, initial, onSave, onClose }: { family: Family; sections: Section[]; initial?: Automation; onSave: (a: AutomationInput) => void; onClose: () => void }) {
  const dev = family.kind === "dev";
  const [name, setName] = useState(initial?.name ?? "");
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [schedule, setSchedule] = useState<Schedule>({ ...defaultSchedule, ...(initial?.schedule ?? {}) });
  const [sectionId, setSectionId] = useState(initial?.sectionId ?? sections.find((s) => s.stage === "current")?.id ?? sections[0]?.id);
  const [workspace, setWorkspace] = useState<"worktree" | "local">(initial?.workspace ?? "worktree");
  const [model, setModel] = useState(initial?.model ?? "sonnet");
  const [notify, setNotify] = useState<Automation["notify"]>(initial?.notify ?? "attention");

  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);

  const set = (patch: Partial<Schedule>) => setSchedule((s) => ({ ...s, ...patch }));
  const valid = name.trim() && prompt.trim();
  const tpl = templates.filter((t) => t.kind === family.kind);
  const upcoming = nextRuns(schedule, 3);

  return (
    <div className="overlay" onMouseDown={onClose}>
      <div className="dialog au-dialog" role="dialog" aria-label={initial ? "Edit automation" : "New automation"} onMouseDown={(e) => e.stopPropagation()}>
        <div className="dlg-head">
          <span className="dlg-crumb">{family.name}</span>
          <span className="crumb-sep">/</span>
          {initial ? "Edit automation" : "New automation"}
        </div>
        <input className="dlg-title" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. Nightly e2e on main" aria-label="Automation name" />

        <div className="dlg-body">
          {!initial && !prompt && (
            <div className="au-tpls">
              {tpl.map((t) => (
                <button
                  key={t.name}
                  className="au-tpl"
                  onClick={() => {
                    setName(t.name);
                    setPrompt(t.prompt);
                    setSchedule(t.schedule);
                  }}
                >
                  <b>{t.name}</b>
                  <span>{describe(t.schedule)}</span>
                </button>
              ))}
            </div>
          )}

          <label className="ns-field">
            <span>Prompt</span>
            <textarea rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="What should Claude do each time it runs?" aria-label="Prompt" />
          </label>

          <div className="ns-field">
            <span>Schedule</span>
            <div className="seg au-seg" role="tablist" aria-label="Schedule kind">
              {kinds.map((k) => (
                <button key={k.id} role="tab" aria-selected={schedule.kind === k.id} className={clsx(schedule.kind === k.id && "on")} onClick={() => set({ kind: k.id })}>
                  {k.label}
                </button>
              ))}
            </div>
            <div className="au-sched-row">
              {schedule.kind === "hourly" && (
                <label>
                  at minute
                  <input type="number" min={0} max={59} value={schedule.minute} aria-label="Minute" onChange={(e) => set({ minute: Math.max(0, Math.min(59, Number(e.target.value))) })} />
                </label>
              )}
              {schedule.kind === "weekly" && (
                <label>
                  on
                  <select value={schedule.day} aria-label="Day" onChange={(e) => set({ day: Number(e.target.value) })}>
                    {days.map((d, i) => (
                      <option key={d} value={i}>
                        {d}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {(schedule.kind === "daily" || schedule.kind === "weekdays" || schedule.kind === "weekly") && (
                <label>
                  at
                  <input type="time" value={schedule.time} aria-label="Time" onChange={(e) => set({ time: e.target.value })} />
                </label>
              )}
              {schedule.kind === "cron" && (
                <label style={{ flex: 1 }}>
                  <input className="mono-input" style={{ flex: 1 }} value={schedule.cron} aria-label="Cron expression" onChange={(e) => set({ cron: e.target.value })} placeholder="0 9 * * 1-5" />
                </label>
              )}
            </div>
            <div className="au-preview">
              {describe(schedule)}
              {upcoming.length > 0 ? ` · next ${upcoming.map((d) => dateLabel(d.getTime())).join(", ")}` : schedule.kind === "cron" ? " · minute hour day-of-month month day-of-week" : ""}
            </div>
          </div>

          <div className="dlg-row">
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
            <label className="ns-field" style={{ width: 150 }}>
              <span>Model</span>
              <select value={model} onChange={(e) => setModel(e.target.value)} aria-label="Model">
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {dev && (
            <div className="ns-field">
              <span>Each run works in</span>
              <div className="ns-types">
                <button className={clsx("ns-type", workspace === "worktree" && "on")} onClick={() => setWorkspace("worktree")} aria-pressed={workspace === "worktree"}>
                  <span className="ns-type-head">
                    <FolderGit2 size={14} strokeWidth={1.75} /> A fresh worktree
                    {workspace === "worktree" && <Check size={13} className="ns-check" />}
                  </span>
                  <span className="ns-type-desc">Isolated; never touches your checkout. Recommended.</span>
                </button>
                <button className={clsx("ns-type", workspace === "local" && "on")} onClick={() => setWorkspace("local")} aria-pressed={workspace === "local"}>
                  <span className="ns-type-head">
                    <GitBranch size={14} strokeWidth={1.75} /> Current branch
                    {workspace === "local" && <Check size={13} className="ns-check" />}
                  </span>
                  <span className="ns-type-desc">Read-only tasks only — reports, digests, audits.</span>
                </button>
              </div>
            </div>
          )}

          <div className="ns-field">
            <span>Notify me</span>
            <div className="seg au-seg">
              <button className={clsx(notify === "attention" && "on")} onClick={() => setNotify("attention")} aria-pressed={notify === "attention"}>
                Only when a run needs me
              </button>
              <button className={clsx(notify === "always" && "on")} onClick={() => setNotify("always")} aria-pressed={notify === "always"}>
                After every run
              </button>
            </div>
          </div>
        </div>

        <div className="dlg-foot">
          <span className="dlg-hint" style={{ fontFamily: "var(--font)" }}>
            Each run opens a session you can follow.
          </span>
          <span className="spacer" />
          <button className="btn sm" onClick={onClose}>
            Cancel
          </button>
          <button className="btn sm primary" disabled={!valid} onClick={() => onSave({ name: name.trim(), prompt: prompt.trim(), schedule, sectionId, workspace: dev ? workspace : undefined, model, notify })}>
            {initial ? "Save" : "Create automation"}
          </button>
        </div>
      </div>
    </div>
  );
}
