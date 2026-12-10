import { relTime } from "../lib";
import { phases, stageLabel, type Attachment, type Family, type Phase, type Project, type Section, type Session, type SessionOptions } from "../types";
import { familyIcons, StatusIcon, statusLabel } from "./Avatar";
import { Composer } from "./Composer";

interface Props {
  project: Project;
  family: Family | undefined;
  families: Family[];
  sections: Section[];
  sessions: Session[];
  onOpen: (id: string) => void;
  onFamily: (id: string) => void;
  /** Start a session from the overview: opens the New session dialog with this first message. */
  onStart: (text: string, options?: SessionOptions, attachments?: Attachment[]) => void;
}

const order = { running: 0, error: 1, review: 2, idle: 3, done: 4 } as const;

export function Home({ project, family, families, sections, sessions, onOpen, onFamily, onStart }: Props) {
  const count = (f: (s: Session) => boolean) => sessions.filter(f).length;
  const weekAgo = Date.now() - 7 * 86_400_000;
  const kpis = [
    { k: "Active agents", v: count((s) => s.status === "running") },
    { k: "Waiting on you", v: count((s) => s.status === "review") },
    { k: "Failed", v: count((s) => s.status === "error") },
    { k: "Done this week", v: count((s) => s.status === "done" && s.updatedAt > weekAgo) },
  ];

  return (
    <section className="home" aria-label="Overview">
      <div className="home-inner">
        <h1>{project.name}</h1>
        <p className="sub">Overview of every session, by space.</p>
        {family && <Composer onSend={onStart} placeholder={`New session in ${family.name} — describe what you want to work on`} />}

        <div className="kpis">
          {kpis.map((x) => (
            <div key={x.k} className="kpi">
              <div className="k">{x.k}</div>
              <div className="v">{x.v}</div>
            </div>
          ))}
        </div>

        {families.map((f) => {
          const Icon = familyIcons[f.icon] ?? familyIcons.folder;
          const secs = sections.filter((s) => s.familyId === f.id);
          const focus = f.kind === "dev" ? secs.find((s) => s.stage === "current") : undefined;
          const ids = new Set((focus ? [focus] : secs).map((s) => s.id));
          const all = sessions.filter((s) => ids.has(s.sectionId));
          const done = all.filter((s) => s.status === "done").length;
          const rows = all.filter((s) => s.status !== "done").sort((a, b) => order[a.status] - order[b.status] || b.updatedAt - a.updatedAt);
          return (
            <div key={f.id} className="fam-block" data-space={f.name}>
              <div className="fam-block-head">
                <Icon size={15} strokeWidth={1.75} style={{ color: "var(--fg-3)" }} />
                <button className="t" onClick={() => onFamily(f.id)}>
                  {f.name}
                </button>
                {focus ? (
                  <>
                    <span className="m">
                      v{focus.title} · {stageLabel[focus.stage!]} · {done}/{all.length}
                    </span>
                    <span className="progress">
                      <i style={{ width: `${all.length ? (done / all.length) * 100 : 0}%` }} />
                    </span>
                  </>
                ) : (
                  <span className="m">
                    {secs.length} section{secs.length === 1 ? "" : "s"}
                  </span>
                )}
              </div>
              <div className="table">
                {rows.map((s) => {
                  const sec = sections.find((x) => x.id === s.sectionId)!;
                  return (
                    <button key={s.id} className="trow" onClick={() => onOpen(s.id)}>
                      <StatusIcon status={s.status} />
                      <span className={s.provisional === 1 ? "ti provisional" : "ti"}>{s.title}</span>
                      <span className="c2">{sec.stage ? `v${sec.title}` : sec.title}</span>
                      <span className="c3">{f.kind === "dev" && s.phase ? <PhaseMini phase={s.phase} /> : <span className="status-text">{statusLabel[s.status]}</span>}</span>
                      <span className="c4">{relTime(s.updatedAt)}</span>
                    </button>
                  );
                })}
                {rows.length === 0 && <div className="trow-empty">{all.length ? "Everything here is done." : "No session yet."}</div>}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function PhaseMini({ phase }: { phase: Phase }) {
  const idx = phases.findIndex((p) => p.id === phase);
  return (
    <span className="phase-mini" title={phases[idx].label}>
      <span className="pm-bars">
        {phases.map((p, i) => (
          <i key={p.id} className={i < idx ? "d" : i === idx ? "c" : ""} />
        ))}
      </span>
      {phases[idx].label}
    </span>
  );
}
