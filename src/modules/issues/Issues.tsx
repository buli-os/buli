import clsx from "clsx";
import { ArrowUpRight, Check, ChevronRight, CircleDot, MessageSquare, Play, Plus, RefreshCw, Search, Tag, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "../../api";
import { ago, relTime } from "../../lib";
import { useQuery, useStore } from "../../store";
import { filterTickets, groupTickets, labelColor, nextLabelColor, sentryLine, sentryState, sourceBadge, sourceLabel, syncIsStale, ticketFacts, ticketKey, ticketPrompt, ticketStatuses, type TicketFilter } from "./tickets";
import type { Family, Integration, Project } from "../../types";
import type { Label, Ticket, TicketStatus } from "./types";
import { Markdown } from "../../components/Markdown";
import { SentryProjectSelect } from "../../components/SentryProjectSelect";
import { useIssuesData } from "./data";

export interface TicketStart {
  ticketId: string;
  title: string;
  firstMessage: string;
}

interface Props {
  project: Project;
  family: Family;
  /** The open issue; kept by the app so coming back from a session lands on it again. */
  selectedId?: string;
  onSelect: (id: string | undefined) => void;
  onOpenSession: (id: string) => void;
  /** Opens the new-session dialog, pre-filled with the ticket's context. */
  onStart: (s: TicketStart) => void;
  onSettings: () => void;
}

/** Issues & feedback: what there is to work on in a Development space, whatever the source. */
export function Issues({ project, family, selectedId: selId, onSelect: setSelId, onOpenSession, onStart, onSettings }: Props) {
  const { snap, act } = useStore();
  const data = useIssuesData();
  const labels = useMemo(() => data.labels.filter((l) => l.projectId === project.id), [data.labels, project.id]);
  const mine = useMemo(() => data.tickets.filter((t) => t.spaceId === family.id), [data.tickets, family.id]);
  const integration = snap.integrations.find((i) => i.projectId === project.id && i.kind === "sentry");
  const sentry = sentryState(family, integration);

  const [filter, setFilter] = useState<TicketFilter>({ source: "all", labelId: null, q: "" });
  const [showDone, setShowDone] = useState(false);
  const [creating, setCreating] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const shown = useMemo(() => filterTickets(mine, filter, labels), [mine, filter, labels]);
  const groups = useMemo(() => groupTickets(shown), [shown]);
  const sel = mine.find((t) => t.id === selId);
  const hasSentry = sentry === "ready" || sentry === "expired" || mine.some((t) => t.source === "sentry");

  const sync = async (quiet: boolean) => {
    if (syncing) return;
    setSyncing(true);
    // A background refresh that fails says so in the banner, not in a toast.
    if (quiet) await rpc("ticket.sync", { spaceId: family.id }).catch(() => {});
    else await act(rpc("ticket.sync", { spaceId: family.id }));
    setSyncing(false);
  };

  // Opening the view refreshes a list that is more than a few minutes old.
  useEffect(() => {
    if (sentry === "ready" && syncIsStale(family)) sync(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [family.id, sentry]);

  const start = async (t: Ticket) => {
    const d = await act(rpc<{ body: string }>("ticket.get", { id: t.id }));
    if (d) onStart({ ticketId: t.id, title: t.title.slice(0, 60), firstMessage: ticketPrompt(t, d.body) });
  };

  const synced = family.ticketsSync;

  return (
    <section className={clsx("issues", sel && "split")} aria-label="Issues & feedback">
      <div className="is-list">
        <header className="ib-head" data-tauri-drag-region>
          <h2>Issues &amp; feedback</h2>
          <label className="is-search">
            <Search size={13} strokeWidth={1.75} />
            <input value={filter.q} onChange={(e) => setFilter({ ...filter, q: e.target.value })} placeholder="Search by title, ID or label" aria-label="Search issues" />
          </label>
          {hasSentry && (
            <div className="is-seg" role="radiogroup" aria-label="Source">
              {(["all", "sentry", "manual"] as const).map((s) => (
                <button key={s} role="radio" aria-checked={filter.source === s} className={clsx(filter.source === s && "on")} onClick={() => setFilter({ ...filter, source: s })}>
                  {s === "all" ? "All" : sourceLabel(s)}
                </button>
              ))}
            </div>
          )}
          {labels.length > 0 && (
            <select className="is-select" value={filter.labelId ?? ""} onChange={(e) => setFilter({ ...filter, labelId: e.target.value || null })} aria-label="Filter by label">
              <option value="">All labels</option>
              {labels.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          )}
          <span className="spacer" />
          {sentry === "ready" && (
            <>
              {synced?.at && <span className="is-synced">Synced {ago(synced.at)}</span>}
              <button className="btn sm is-refresh" onClick={() => sync(false)} disabled={syncing} title="Fetch the latest issues from Sentry">
                <RefreshCw size={12} className={clsx(syncing && "spin")} /> Refresh
              </button>
            </>
          )}
          <button className="btn sm primary" onClick={() => setCreating(true)}>
            <Plus size={12} /> New issue
          </button>
        </header>

        <SentryBanner state={sentry} family={family} project={project} integration={integration} onSettings={onSettings} />
        {sentry === "ready" && synced?.error && (
          <div className="is-banner warn" role="status">
            <span>
              <b>Sentry could not be reached.</b> {synced.error} {synced.at ? "The list below is the last copy Buli fetched." : ""}
            </span>
          </div>
        )}
        {sentry === "ready" && synced?.capped && !synced.error && <div className="is-banner">Showing the 100 most recently active Sentry issues of the last 30 days. Older ones stay in Sentry.</div>}

        <div className="is-rows">
          {mine.length === 0 ? (
            <div className="ib-zero big">
              <CircleDot size={18} />
              <b>Nothing to work on yet</b>
              Write an issue down, or connect Sentry to bring its issues in.
              <button className="btn sm" style={{ marginTop: 10 }} onClick={() => setCreating(true)}>
                New issue
              </button>
            </div>
          ) : shown.length === 0 ? (
            <div className="ib-zero">
              <b>No issue matches</b>
              <button className="btn sm" style={{ marginTop: 10 }} onClick={() => setFilter({ source: "all", labelId: null, q: "" })}>
                Clear filters
              </button>
            </div>
          ) : (
            groups.map((g) => {
              // Done is folded away unless asked for, or a search is looking into it.
              const open = g.status !== "done" || showDone || !!filter.q.trim();
              if (g.tickets.length === 0 && g.status !== "todo") return null;
              return (
                <div key={g.status} className="is-group" role="group" aria-label={g.label}>
                  <button className="is-group-head" onClick={() => g.status === "done" && setShowDone((v) => !v)} aria-expanded={open} disabled={g.status !== "done"}>
                    {g.status === "done" && <ChevronRight size={13} className={clsx("is-chev", open && "open")} />}
                    <StatusDot status={g.status} />
                    {g.label}
                    <span className="is-n">{g.tickets.length}</span>
                  </button>
                  {open &&
                    g.tickets.map((t) => (
                      <div key={t.id} role="button" tabIndex={0} className={clsx("is-row", t.id === sel?.id && "on")} onClick={() => setSelId(t.id)} onKeyDown={(e) => e.key === "Enter" && setSelId(t.id)} data-ticket={ticketKey(t)}>
                        <StatusDot status={t.status} />
                        <span className={clsx("is-src", t.source)}>{sourceLabel(t.source)}</span>
                        <span className="is-key">{ticketKey(t)}</span>
                        <span className="is-title">{t.title}</span>
                        {sourceBadge(t) && <span className="is-badge">{sourceBadge(t)}</span>}
                        <span className="is-labels">
                          {t.labelIds.map((id) => {
                            const l = labels.find((x) => x.id === id);
                            return l && <LabelChip key={id} label={l} />;
                          })}
                        </span>
                        <button
                          className="btn sm is-start"
                          onClick={(e) => {
                            e.stopPropagation();
                            start(t);
                          }}
                          aria-label={`Start a session on ${ticketKey(t)}`}
                        >
                          <Play size={11} /> Start session
                        </button>
                        <SessionLink ticket={t} onOpenSession={onOpenSession} />
                        <span className="is-facts">{ticketFacts(t)}</span>
                        <span className="is-age">{relTime(t.updatedAt)}</span>
                      </div>
                    ))}
                </div>
              );
            })
          )}
        </div>
      </div>

      {sel && <IssueDetail key={sel.id} ticket={sel} project={project} labels={labels} canFetch={sentry === "ready"} onClose={() => setSelId(undefined)} onStart={() => start(sel)} onOpenSession={onOpenSession} />}
      {creating && (
        <NewIssue
          family={family}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            setSelId(id);
          }}
        />
      )}
    </section>
  );
}

/** The session(s) started from a ticket, one click away from its row: opens the latest. */
function SessionLink({ ticket: t, onOpenSession }: { ticket: Ticket; onOpenSession: (id: string) => void }) {
  const { snap } = useStore();
  const sessions = t.sessionIds.map((id) => snap.sessions.find((s) => s.id === id)).filter((s) => !!s);
  if (sessions.length === 0) return <span className="is-sess-link none" aria-hidden />;
  const latest = sessions.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
  return (
    <button
      className="is-sess-link"
      title={sessions.length > 1 ? `Open the latest of ${sessions.length} sessions: ${latest.title}` : `Open session: ${latest.title}`}
      aria-label={`Open session ${latest.title}`}
      onClick={(e) => {
        e.stopPropagation();
        onOpenSession(latest.id);
      }}
    >
      <MessageSquare size={12} strokeWidth={1.75} />
      {sessions.length > 1 && <span>{sessions.length}</span>}
    </button>
  );
}

export function StatusDot({ status }: { status: TicketStatus }) {
  return <span className={clsx("is-dot", status)} aria-hidden />;
}

function LabelChip({ label, onRemove }: { label: Label; onRemove?: () => void }) {
  return (
    <span className="is-label">
      <i style={{ background: labelColor(label.color) }} />
      {label.name}
      {onRemove && (
        <button onClick={onRemove} aria-label={`Remove label ${label.name}`}>
          <X size={11} />
        </button>
      )}
    </span>
  );
}

/** What stands between this space and its Sentry issues, with the one action that moves it forward. */
function SentryBanner({ state, family, project, integration, onSettings }: { state: ReturnType<typeof sentryState>; family: Family; project: Project; integration?: Integration; onSettings: () => void }) {
  const { act } = useStore();
  if (state === "ready") return null;
  if (state === "expired")
    return (
      <div className="is-banner warn" role="status">
        <span>
          <b>Sentry needs you to sign in again.</b> The list below is the last copy Buli fetched.
        </span>
        <button className="btn sm" onClick={() => act(rpc("integration.connect", { projectId: project.id, kind: "sentry" }), "Finish signing in to Sentry in your browser")}>
          Reconnect
        </button>
      </div>
    );
  if (state === "choose-project")
    return (
      <div className="is-banner">
        <span>
          <b>Which Sentry project feeds this space?</b> Organisation {integration?.config.org}.
        </span>
        <SentryProjectSelect projectId={project.id} value="" onChange={(v) => act(rpc("space.update", { id: family.id, sentryProject: v }))} />
      </div>
    );
  return (
    <div className="is-banner">
      <span>
        <b>Bring in Sentry issues.</b> {state === "choose-org" ? "Choose the Sentry organisation for this project." : "Connect Sentry for this project, then pick a Sentry project for this space."}
      </span>
      <button className="btn sm" onClick={onSettings}>
        {state === "choose-org" ? "Choose organisation" : "Connect Sentry"}
      </button>
    </div>
  );
}

function IssueDetail({ ticket: t, project, labels, canFetch, onClose, onStart, onOpenSession }: { ticket: Ticket; project: Project; labels: Label[]; canFetch: boolean; onClose: () => void; onStart: () => void; onOpenSession: (id: string) => void }) {
  const { snap, act } = useStore();
  const detail = useQuery<{ body: string; bodyFetchedAt: number | null; detailError?: string }>("ticket.get", { id: t.id }, { live: false });
  const manual = t.source === "manual";
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(t.title);
  const [body, setBody] = useState("");
  const [picking, setPicking] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const sessions = t.sessionIds.map((id) => snap.sessions.find((s) => s.id === id)).filter((s) => !!s);
  const mine = t.labelIds.map((id) => labels.find((l) => l.id === id)).filter((l) => !!l);
  const setLabels = (ids: string[]) => act(rpc("ticket.setLabels", { id: t.id, labelIds: ids }));

  const save = async () => {
    const ok = await act(rpc("ticket.update", { id: t.id, title: title.trim(), body }).then(() => true));
    if (!ok) return;
    setEditing(false);
    detail.reload();
  };

  return (
    <div className="is-detail" role="region" aria-label={`Issue ${ticketKey(t)}`}>
      <div className="is-d-top">
        <span className="is-d-src">
          {sourceLabel(t.source)} · {ticketKey(t)}
        </span>
        {t.url && (
          <button className="ib-open" style={{ marginLeft: 0 }} onClick={() => act(rpc("files.open", { target: t.url }))}>
            Open in Sentry <ArrowUpRight size={13} />
          </button>
        )}
        <span className="spacer" />
        <button className="btn sm primary" onClick={onStart}>
          <Play size={11} /> Start session
        </button>
        <button className="icon-btn" onClick={onClose} title="Close" aria-label="Close issue">
          <X size={15} strokeWidth={1.75} />
        </button>
      </div>

      {editing ? (
        <input className="is-d-title-input" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Issue title" />
      ) : (
        <h3 className="is-d-title">{t.title}</h3>
      )}

      <dl className="is-props">
        <dt>Status</dt>
        <dd>
          <StatusDot status={t.status} />
          <select className="is-select" value={t.status} onChange={(e) => act(rpc("ticket.update", { id: t.id, status: e.target.value }))} aria-label="Status">
            {ticketStatuses.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
          {sourceBadge(t) && <span className="is-badge">{sourceBadge(t)}</span>}
        </dd>
        <dt>Labels</dt>
        <dd className="is-d-labels">
          {mine.map((l) => (
            <LabelChip key={l.id} label={l} onRemove={() => setLabels(t.labelIds.filter((x) => x !== l.id))} />
          ))}
          <span className="pop-wrap">
            <button className="is-label add" onClick={() => setPicking((v) => !v)} aria-expanded={picking}>
              <Tag size={11} /> Add label
            </button>
            {picking && <LabelPicker projectId={project.id} labels={labels} selected={t.labelIds} onChange={setLabels} onClose={() => setPicking(false)} />}
          </span>
        </dd>
        {!manual && (
          <>
            <dt>Sentry</dt>
            <dd>{sentryLine(t) || "—"}</dd>
          </>
        )}
      </dl>

      {sessions.length > 0 && (
        <>
          <h4 className="is-h">Sessions</h4>
          <div className="is-sessions">
            {sessions.map((s) => (
              <button key={s.id} className="is-session" onClick={() => onOpenSession(s.id)}>
                <span className="is-title">{s.title}</span>
                <span className="is-facts">
                  {s.phase ? s.phase[0].toUpperCase() + s.phase.slice(1) : "Fast track"} · started {ago(s.createdAt)}
                </span>
              </button>
            ))}
          </div>
        </>
      )}

      <h4 className="is-h">
        {manual ? "Description" : "Details from Sentry"}
        {manual && !editing && (
          <button
            className="btn sm"
            onClick={() => {
              setTitle(t.title);
              setBody(detail.data?.body ?? "");
              setEditing(true);
            }}
          >
            Edit
          </button>
        )}
      </h4>
      {editing ? (
        <>
          <textarea className="is-d-body-input" rows={8} value={body} onChange={(e) => setBody(e.target.value)} placeholder="What is wrong, what you expected, how to reproduce it…" aria-label="Issue description" />
          <div className="is-d-actions">
            <button className="btn sm" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button className="btn sm primary" disabled={!title.trim()} onClick={save}>
              Save
            </button>
          </div>
        </>
      ) : detail.loading ? (
        <p className="is-note">Loading…</p>
      ) : detail.data?.body ? (
        <Markdown text={detail.data.body} className="md is-md" />
      ) : (
        <p className="is-note">{manual ? "No description." : canFetch ? "Sentry returned no details for this issue." : "Connect Sentry to load the details of this issue."}</p>
      )}
      {(detail.data?.detailError || detail.error) && <p className="is-note err">{detail.data?.detailError ?? detail.error}</p>}

      <p className="is-note foot">
        {manual ? "Written in Buli." : `${detail.data?.bodyFetchedAt ? `Fetched ${ago(detail.data.bodyFetchedAt)}. ` : ""}Labels and status live in Buli only; nothing is written back to Sentry.`}
        {manual && !editing && (
          <button className={clsx("btn sm", confirmDelete && "danger-btn")} onClick={() => (confirmDelete ? act(rpc("ticket.delete", { id: t.id }), "Issue deleted").then(onClose) : setConfirmDelete(true))}>
            <Trash2 size={12} /> {confirmDelete ? "Confirm delete" : "Delete"}
          </button>
        )}
      </p>
    </div>
  );
}

/** Tick the project's labels on or off, or type a new name to create one. */
function LabelPicker({ projectId, labels, selected, onChange, onClose }: { projectId: string; labels: Label[]; selected: string[]; onChange: (ids: string[]) => void; onClose: () => void }) {
  const { act } = useStore();
  const [q, setQ] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);

  const name = q.trim();
  const matches = labels.filter((l) => l.name.toLowerCase().includes(name.toLowerCase()));
  const exact = labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  const create = async () => {
    if (!name) return;
    if (exact) return toggle(exact.id);
    const r = await act(rpc<{ id: string }>("label.create", { projectId, name, color: nextLabelColor(labels) }));
    if (r) onChange([...selected, r.id]);
    setQ("");
  };

  return (
    <div className="menu is-picker" ref={ref} role="dialog" aria-label="Labels">
      <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} placeholder="Find or create a label" aria-label="Label name" />
      {matches.map((l) => (
        <button key={l.id} className="menu-item" role="menuitemcheckbox" aria-checked={selected.includes(l.id)} onClick={() => toggle(l.id)}>
          <i className="is-swatch" style={{ background: labelColor(l.color) }} />
          {l.name}
          {selected.includes(l.id) && <Check size={13} className="r" />}
        </button>
      ))}
      {name && !exact && (
        <button className="menu-item" onClick={create}>
          <Plus size={13} /> Create “{name}”
        </button>
      )}
      {!name && labels.length === 0 && <div className="menu-label">No labels yet. Type a name to create one.</div>}
    </div>
  );
}

function NewIssue({ family, onClose, onCreated }: { family: Family; onClose: () => void; onCreated: (id: string) => void }) {
  const { act } = useStore();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  const submit = async () => {
    if (!title.trim()) return;
    const r = await act(rpc<{ id: string }>("ticket.create", { spaceId: family.id, title: title.trim(), body }), "Issue created");
    if (r) onCreated(r.id);
  };
  return (
    <div className="overlay" onMouseDown={onClose}>
      <div
        className="dialog"
        role="dialog"
        aria-label="New issue"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || (e.target as HTMLElement).tagName === "INPUT")) submit();
        }}
      >
        <div className="dlg-head">
          <span className="dlg-crumb">{family.name}</span>
          <span className="crumb-sep">/</span>
          New issue
        </div>
        <input className="dlg-title" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What needs attention?" aria-label="Issue title" />
        <div className="dlg-body">
          <label className="ns-field">
            <span>
              Description <em className="ns-opt">optional</em>
            </span>
            <textarea rows={6} value={body} onChange={(e) => setBody(e.target.value)} placeholder="What is wrong, what you expected, how to reproduce it…" aria-label="Issue description" />
          </label>
        </div>
        <div className="dlg-foot">
          <span className="spacer" />
          <button className="btn sm" onClick={onClose}>
            Cancel
          </button>
          <button className="btn sm primary" disabled={!title.trim()} onClick={submit}>
            Create issue
          </button>
        </div>
      </div>
    </div>
  );
}
