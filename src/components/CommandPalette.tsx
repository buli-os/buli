import clsx from "clsx";
import { Archive, ArrowRight, CornerDownLeft, FileText, Inbox, LayoutGrid, MessageCircleDashed, MessageSquare, Plus, Search, Settings, Sparkles, User, Zap } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "../api";
import { findMarks, relTime } from "../lib";
import { useModules } from "../modules/host";
import { useStore } from "../store";
import { phases, type Family, type Phase, type Project, type SearchHit, type Session } from "../types";
import { familyIcons, StatusIcon } from "./Avatar";

type Scope = "space" | "project";

export interface Jump {
  sessionId: string;
  phase?: Phase | null;
  seq?: number;
}

interface Action {
  id: string;
  label: string;
  hint?: string;
  icon: typeof Search;
  run: () => void;
}

interface Props {
  project: Project;
  family: Family | undefined;
  families: Family[];
  sessions: Session[];
  onJump: (j: Jump) => void;
  onFamily: (id: string) => void;
  actions: { newSession: () => void; ephemeral: () => void; settings: () => void; overview: () => void; inbox: () => void; automations: () => void };
  onClose: () => void;
}

const groupLabel: Record<SearchHit["kind"], string> = { session: "Sessions", mine: "Your messages", claude: "Claude's replies", artifact: "Artifacts" };
const groupOrder: SearchHit["kind"][] = ["session", "mine", "claude", "artifact"];
const kindIcon: Record<SearchHit["kind"], typeof Search> = { session: MessageSquare, mine: User, claude: Sparkles, artifact: FileText };

/** ⌘K: search sessions, your messages, Claude's replies and artifacts, plus a few actions. */
export function CommandPalette(p: Props) {
  const { modules, ctx } = useModules();
  const [q, setQ] = useState("");
  const [scope, setScope] = useState<Scope>("space");
  const [cursor, setCursor] = useState(0);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searched, setSearched] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const hasSpace = !!p.family;
  const effScope: Scope = hasSpace ? scope : "project";

  useEffect(() => {
    const query = q.trim();
    if (!query) {
      setHits([]);
      setSearched("");
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      rpc<SearchHit[]>("search", { q: query, ...(effScope === "space" ? { spaceId: p.family!.id } : { projectId: p.project.id }) })
        .then((r) => {
          if (!alive) return;
          setHits(r);
          setSearched(query);
        })
        .catch(() => alive && setHits([]));
    }, 90);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q, effScope, p.family, p.project.id]);

  const actions: Action[] = [
    { id: "new", label: "New session", hint: "⌘N", icon: Plus, run: p.actions.newSession },
    { id: "ephemeral", label: "Ephemeral chat", hint: "⇧⌘N", icon: MessageCircleDashed, run: p.actions.ephemeral },
    { id: "inbox", label: "Go to Needs review", hint: "⇧⌘R", icon: Inbox, run: p.actions.inbox },
    { id: "overview", label: "Go to overview", hint: "⇧⌘O", icon: LayoutGrid, run: p.actions.overview },
    // Modules, in the order of the sidebar.
    ...[...modules.filter((m) => m.nav.slot === "list"), ...modules.filter((m) => m.nav.slot === "top"), ...modules.filter((m) => m.nav.slot === "tools")].flatMap((m) => (m.commands ?? []).map((c) => ({ id: c.id, label: c.label, hint: c.hint, icon: c.icon, run: () => c.run(ctx) }))),
    { id: "autos", label: "Go to Automations", hint: "⇧⌘A", icon: Zap, run: p.actions.automations },
    ...p.families.filter((f) => f.id !== p.family?.id).map((f) => ({ id: `sp-${f.id}`, label: `Switch to ${f.name}`, hint: `⌘${p.families.indexOf(f) + 1}`, icon: familyIcons[f.icon] ?? familyIcons.folder, run: () => p.onFamily(f.id) })),
    { id: "settings", label: "Settings", hint: "⌘,", icon: Settings, run: p.actions.settings },
  ];
  const qn = q.trim().toLowerCase();
  const matchedActions = qn ? actions.filter((a) => a.label.toLowerCase().includes(qn)) : actions;

  const recent = useMemo(() => [...p.sessions].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6), [p.sessions]);

  type Row = { type: "hit"; hit: SearchHit } | { type: "recent"; s: Session } | { type: "action"; action: Action } | { type: "label"; label: string };
  const rows: Row[] = [];
  if (!q.trim()) {
    if (recent.length) rows.push({ type: "label", label: "Recent" }, ...recent.map((s) => ({ type: "recent" as const, s })));
  } else {
    for (const k of groupOrder) {
      const g = hits.filter((h) => h.kind === k).slice(0, k === "session" ? 4 : 6);
      if (g.length) rows.push({ type: "label", label: groupLabel[k] }, ...g.map((hit) => ({ type: "hit" as const, hit })));
    }
  }
  if (matchedActions.length) rows.push({ type: "label", label: "Actions" }, ...matchedActions.map((action) => ({ type: "action" as const, action })));
  const selectable = rows.filter((r) => r.type !== "label");

  useEffect(() => setCursor(0), [q, scope, hits.length]);
  useEffect(() => {
    listRef.current?.querySelector(".cp-row.hl")?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const choose = (r: Row | undefined) => {
    if (!r || r.type === "label") return;
    p.onClose();
    if (r.type === "action") return r.action.run();
    if (r.type === "recent") return p.onJump({ sessionId: r.s.id });
    const h = r.hit;
    p.onJump({ sessionId: h.sessionId, phase: h.kind === "session" ? undefined : h.phase, seq: h.seq });
  };

  let sel = -1;
  const settled = q.trim() && searched === q.trim();

  return (
    <div className="overlay cp-overlay" onMouseDown={p.onClose}>
      <div className="cp" role="dialog" aria-label="Search" onMouseDown={(e) => e.stopPropagation()}>
        <div className="cp-input">
          <Search size={16} strokeWidth={1.75} />
          <input
            autoFocus
            value={q}
            aria-label="Search"
            onChange={(e) => setQ(e.target.value)}
            placeholder={effScope === "space" ? `Search ${p.family!.name} — sessions, messages, artifacts…` : `Search all of ${p.project.name}…`}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const d = e.key === "ArrowDown" ? 1 : -1;
                setCursor((c) => (c + d + selectable.length) % Math.max(1, selectable.length));
              } else if (e.key === "Enter") {
                e.preventDefault();
                choose(selectable[cursor]);
              } else if (e.key === "Tab") {
                e.preventDefault();
                if (hasSpace) setScope((s) => (s === "space" ? "project" : "space"));
              } else if (e.key === "Escape") p.onClose();
            }}
          />
          {hasSpace && (
            <button className="cp-scope" onClick={() => setScope((s) => (s === "space" ? "project" : "space"))} title="Switch scope  ⇥" aria-label="Search scope">
              {effScope === "space" ? p.family!.name : `All ${p.project.name}`}
              <kbd>⇥</kbd>
            </button>
          )}
        </div>

        <div className="cp-list" ref={listRef} role="listbox">
          {rows.map((r, i) => {
            if (r.type === "label")
              return (
                <div key={`l-${r.label}-${i}`} className="cp-label">
                  {r.label}
                </div>
              );
            sel++;
            const idx = sel;
            const hl = cursor === idx;
            if (r.type === "action") {
              const A = r.action;
              return (
                <button key={A.id} role="option" aria-selected={hl} className={clsx("cp-row", hl && "hl")} onMouseMove={() => setCursor(idx)} onClick={() => choose(r)}>
                  <span className="cp-ic">
                    <A.icon size={14} strokeWidth={1.75} />
                  </span>
                  <span className="cp-main">
                    <span className="cp-title">{A.label}</span>
                  </span>
                  {A.hint && <kbd className="cp-hint">{A.hint}</kbd>}
                </button>
              );
            }
            if (r.type === "recent") {
              const s = r.s;
              return (
                <button key={s.id} role="option" aria-selected={hl} className={clsx("cp-row session", hl && "hl")} onMouseMove={() => setCursor(idx)} onClick={() => choose(r)}>
                  <span className="cp-ic">
                    <StatusIcon status={s.status} />
                  </span>
                  <span className="cp-main">
                    <span className="cp-title">{s.title}</span>
                    <span className="cp-sub">{[s.branch, s.phase && phases.find((x) => x.id === s.phase)?.label].filter(Boolean).join(" · ") || "Conversation"}</span>
                  </span>
                  <span className="cp-when">{relTime(s.updatedAt)}</span>
                </button>
              );
            }
            return <HitRow key={r.hit.id} hit={r.hit} hl={hl} families={p.families} showSpace={effScope === "project"} onHover={() => setCursor(idx)} onClick={() => choose(r)} />;
          })}
          {settled && hits.length === 0 && (
            <div className="cp-empty">
              No match in {effScope === "space" ? p.family!.name : p.project.name}.
              {effScope === "space" && (
                <button onClick={() => setScope("project")}>
                  Search all of {p.project.name} <ArrowRight size={12} />
                </button>
              )}
            </div>
          )}
        </div>

        <div className="cp-foot">
          <span>
            <kbd>↑↓</kbd> navigate
          </span>
          <span>
            <kbd>
              <CornerDownLeft size={10} />
            </kbd>{" "}
            open
          </span>
          {hasSpace && (
            <span>
              <kbd>⇥</kbd> {effScope === "space" ? "search whole project" : "back to this space"}
            </span>
          )}
          <span className="spacer" />
          {settled && <span>{hits.length} results</span>}
        </div>
      </div>
    </div>
  );
}

function HitRow({ hit, hl, families, showSpace, onHover, onClick }: { hit: SearchHit; hl: boolean; families: Family[]; showSpace: boolean; onHover: () => void; onClick: () => void }) {
  const I = kindIcon[hit.kind];
  const { snap } = useStore();
  const archived = snap.sessions.find((s) => s.id === hit.sessionId)?.archivedAt != null;
  const fam = families.find((f) => f.id === hit.familyId);
  const phase = fam?.kind === "dev" && hit.phase ? phases.find((x) => x.id === hit.phase)?.label : undefined;
  const text = hit.kind === "session" ? hit.title : hit.snippet;
  const sub = [showSpace && fam?.name, hit.kind === "session" ? (hit.branch ?? "Conversation") : hit.kind === "artifact" ? `${hit.title} · ${hit.sessionTitle}` : hit.sessionTitle, phase].filter(Boolean).join(" · ");
  return (
    <button role="option" aria-selected={hl} className={clsx("cp-row", hl && "hl", hit.kind)} onMouseMove={onHover} onClick={onClick}>
      <span className="cp-ic">{hit.kind === "session" ? <StatusIcon status={hit.status} /> : <I size={14} strokeWidth={1.75} />}</span>
      <span className="cp-main">
        <span className={hit.kind === "session" ? "cp-title" : "cp-snip"}>{mark(text, findMarks(text, hit.words))}</span>
        <span className="cp-sub">{sub}</span>
      </span>
      {archived && (
        <span className="archived-pill">
          <Archive size={11} /> Archived
        </span>
      )}
      <span className="cp-when">{relTime(hit.updatedAt)}</span>
    </button>
  );
}

function mark(text: string, marks: [number, number][]) {
  if (!marks.length) return text;
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const [a, b] of marks) {
    out.push(text.slice(last, a), <mark key={a}>{text.slice(a, b)}</mark>);
    last = b;
  }
  out.push(text.slice(last));
  return out;
}
