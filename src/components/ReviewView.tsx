import clsx from "clsx";
import { Check, ChevronRight, CircleAlert, Gauge, ListChecks, MessageSquareCode, Play, RotateCw, ShieldAlert, SkipForward, TestTubeDiagonal, Wrench } from "lucide-react";
import { useState } from "react";
import { rpc } from "../api";
import { useQuery, useStore } from "../store";
import type { Family, Level, ManualTest, Review, Session } from "../types";
import { fixText, ManualReviewCard } from "./ManualReview";
import { RunLauncher } from "./RunPanel";

const levelLabel: Record<Level, string> = { high: "High", medium: "Medium", low: "Low" };

/** Review phase: run the app, end-to-end run, code findings, regression risks, performance, manual tests. */
export function ReviewView({ ws, family, onFix, onOpenCodeReview, onOpenFile, readOnly }: { ws: Session; family: Family; onFix: (text: string) => void; onOpenCodeReview: (path?: string) => void; onOpenFile?: (path: string, line?: number) => void; readOnly?: boolean }) {
  const sessionId = ws.id;
  const { act, snap } = useStore();
  const asks = (snap.reviewChats ?? []).filter((c) => c.reviewOf === sessionId).length;
  const q = useQuery<Review>("review.get", { sessionId });
  // Sections start folded; the summary above says where to look. "Run the app" stays open.
  const [open, setOpen] = useState<Set<string>>(() => new Set(["run"]));
  const toggle = (id: string, force?: boolean) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (force ?? !next.has(id)) next.add(id);
      else next.delete(id);
      return next;
    });
  const sec = (id: string) => ({ id, open: open.has(id), onToggle: () => toggle(id) });
  const r = q.data;
  if (!r) return <div className="rv-loading">Loading the review…</div>;

  const e2e = r.e2e;
  const results = e2e?.results ?? [];
  const failed = results.filter((t) => t.result === "fail").length;
  const flaky = results.filter((t) => t.result === "flaky").length;
  const passed = results.filter((t) => t.result === "pass").length;
  const blocking = r.findings.filter((f) => f.severity === "high").length;
  const done = r.manual.filter((m) => m.doneAt).length;
  const e2eValue = !e2e ? "—" : e2e.status === "running" ? "Running" : e2e.status === "skipped" ? "Not set up" : e2e.status === "stopped" ? "Skipped" : results.length ? `${passed}/${results.length}` : e2e.status === "passed" ? "Passed" : "Failed";
  const e2eTone = !e2e || e2e.status === "skipped" || e2e.status === "stopped" ? "warn" : e2e.status === "running" ? "run" : e2e.status === "failed" || failed ? "bad" : "ok";

  return (
    <div className="review">
      <div className="rv-summary">
        <Stat label="E2E" value={e2eValue} tone={e2eTone} />
        <Stat label="To fix" value={r.hasReport ? String(r.findings.length) : "—"} tone={blocking ? "bad" : r.hasReport ? "ok" : "warn"} />
        <Stat label="Regression risks" value={r.hasReport ? String(r.regressions.length) : "—"} tone={r.regressions.some((x) => x.risk === "high") ? "bad" : r.regressions.length ? "warn" : "ok"} />
        <Stat label="Manual tests" value={`${done}/${r.manual.length}`} tone={r.manual.length === 0 ? "warn" : done === r.manual.length ? "ok" : "warn"} />
      </div>

      <nav className="rv-nav" aria-label="Review sections">
        {[
          ["run", "Run"],
          ["e2e", "E2E"],
          ["findings", "AI review"],
          ["code", "Manual review"],
          ["regressions", "Regressions"],
          ["perf", "Performance"],
          ["manual", "Manual tests"],
        ].map(([id, l]) => (
          <a key={id} href={`#rv-${id}`} onClick={() => toggle(id, true)}>
            {l}
          </a>
        ))}
      </nav>

      {!readOnly && (
        <Section {...sec("run")} icon={Play} title="Run the app" aside={<span className="rv-count">{ws.workspace === "worktree" ? "This worktree" : (ws.branch ?? "Current branch")}</span>}>
          <p className="rv-why">Launch this session's checkout to try the change by hand. It keeps running in the background; stop it from here or from the Run panel.</p>
          <div className="rv-run">
            <RunLauncher ws={ws} family={family} />
          </div>
        </Section>
      )}

      <Section
        {...sec("e2e")}
        icon={TestTubeDiagonal}
        title="End-to-end tests"
        aside={
          !readOnly &&
          (e2e?.status === "running" ? (
            <button className="btn sm" onClick={() => act(rpc("review.skipE2e", { sessionId }), "End-to-end run skipped")}>
              <SkipForward size={12} /> Skip
            </button>
          ) : (
            <button className="btn sm" onClick={() => act(rpc("review.rerun", { sessionId }))}>
              <RotateCw size={12} /> {e2e ? "Re-run" : "Run"}
            </button>
          ))
        }
      >
        {!e2e && <p className="rv-why">{r.autoE2e ? "No run yet. It starts by itself when the session enters Review." : "No run yet. Automatic runs are off for this space."}</p>}
        {e2e && (
          <>
            <p className="rv-why">
              {e2e.reason} {e2e.command && <code>{e2e.command}</code>}
            </p>
            {e2e.status === "running" && (
              <div className="rv-running" role="status">
                <span className="spin-dot" /> Running the suite…
              </div>
            )}
            {e2e.status === "stopped" && <p className="rv-why">You skipped this run. The suite was stopped before it finished.</p>}
            {results.length > 0 && (
              <div className="rv-table">
                {results.map((t, i) => (
                  <div key={i} className={clsx("rv-e2e", t.result)}>
                    <span className="ic">{t.result === "pass" ? <Check size={12} strokeWidth={2.25} /> : t.result === "fail" ? "✕" : "~"}</span>
                    <span className="n">{t.name}</span>
                    <span className="f">{t.file}</span>
                    <span className="d">{t.duration}</span>
                  </div>
                ))}
              </div>
            )}
            {e2e.status !== "running" && e2e.status !== "skipped" && e2e.status !== "stopped" && results.length === 0 && e2e.output && <pre className="rv-output">{e2e.output.slice(-1500)}</pre>}
            {(failed > 0 || flaky > 0 || e2e.status === "failed") && (
              <div className="rv-note">
                <span>{failed > 0 ? `${failed} failing` : e2e.status === "failed" ? "The suite failed" : ""}</span>
                {flaky > 0 && <span>{flaky} flaky</span>}
                <span className="spacer" />
                {!readOnly && (
                  <button className="btn sm" onClick={() => onFix("The end-to-end run is failing. Fix the failing tests, then tell me so I can re-run them.")}>
                    <Wrench size={12} /> Ask Claude to fix
                  </button>
                )}
              </div>
            )}
          </>
        )}
        {!readOnly && (
          <label className="rv-auto">
            <input type="checkbox" checked={r.autoE2e} onChange={(e) => act(rpc("review.setAutoE2e", { sessionId, auto: e.target.checked }))} />
            Run automatically when a session of this space enters Review
          </label>
        )}
      </Section>

      <Section {...sec("findings")} icon={CircleAlert} title="AI Code review" aside={r.hasReport && <span className="rv-count">{r.findings.length} findings</span>}>
        {!r.hasReport && <p className="rv-why">Claude has not reported yet. The review is requested automatically when the phase starts.</p>}
        {r.hasReport && r.findings.length === 0 && <p className="rv-why">No findings.</p>}
        {r.findings.map((f, i) => (
          <div key={i} className="rv-finding">
            <span className={clsx("lvl", f.severity)}>{levelLabel[f.severity]}</span>
            <div className="rv-f-body">
              <div className="rv-f-title">{f.title}</div>
              {f.file &&
                (onOpenFile ? (
                  <button className="rv-f-loc link" onClick={() => onOpenFile(f.file!, f.line ?? undefined)} title="Open in the IDE">
                    {f.file}
                    {f.line ? `:${f.line}` : ""}
                  </button>
                ) : (
                  <div className="rv-f-loc">
                    {f.file}
                    {f.line ? `:${f.line}` : ""}
                  </div>
                ))}
              {f.detail && <p>{f.detail}</p>}
              {f.fix && (
                <p className="rv-fix">
                  <b>Suggested fix</b> {f.fix}
                </p>
              )}
            </div>
            {!readOnly && (
              <button className="btn sm" onClick={() => onFix(fixText(f))}>
                Fix
              </button>
            )}
          </div>
        ))}
      </Section>

      <Section {...sec("code")} icon={MessageSquareCode} title="Manual code review" aside={asks > 0 && <span className="rv-count">{`${asks} Ask AI block${asks > 1 ? "s" : ""}`}</span>}>
        <ManualReviewCard ws={ws} onOpen={onOpenCodeReview} />
      </Section>

      <Section {...sec("regressions")} icon={ShieldAlert} title="Possible regressions">
        {r.regressions.length === 0 && <p className="rv-why">{r.hasReport ? "None identified." : "Reported with the code review."}</p>}
        <div className="rv-grid">
          {r.regressions.map((x) => (
            <div key={x.area} className="rv-reg">
              <div className="rv-reg-head">
                <b>{x.area}</b>
                <span className={clsx("lvl", x.risk)}>{levelLabel[x.risk]}</span>
              </div>
              <p>{x.why}</p>
              {x.coverage && <div className={clsx("rv-cov", /^not/i.test(x.coverage) && "gap")}>{x.coverage}</div>}
            </div>
          ))}
        </div>
      </Section>

      <Section {...sec("perf")} icon={Gauge} title="Performance">
        {r.perf.length === 0 && <p className="rv-why">{r.hasReport ? "No impact reported." : "Reported with the code review."}</p>}
        {r.perf.map((x) => (
          <div key={x.title} className="rv-perf">
            <span className={clsx("lvl", x.impact)}>{levelLabel[x.impact]}</span>
            <div className="rv-f-body">
              <div className="rv-f-title">{x.title}</div>
              <p>{x.detail}</p>
              {x.metric && <div className="rv-metric">{x.metric}</div>}
            </div>
          </div>
        ))}
      </Section>

      <Section {...sec("manual")} icon={ListChecks} title="Manual tests" aside={<span className="rv-count">{done} of {r.manual.length} done</span>}>
        <p className="rv-why">{r.manual.length ? "What automation can't cover. Check each one once it passes — approval stays locked until all are done." : "None yet. Claude adds the checks that need a human."}</p>
        {r.manual.map((m, i) => (
          <ManualCard key={m.id} n={i + 1} m={m} readOnly={readOnly} onToggle={() => act(rpc("manual.toggle", { id: m.id }))} />
        ))}
      </Section>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone: "ok" | "warn" | "bad" | "run" }) {
  return (
    <div className={clsx("rv-stat", tone)}>
      <span className="k">
        <i />
        {label}
      </span>
      <span className="v">{value}</span>
    </div>
  );
}

function Section({ id, open, onToggle, icon: I, title, aside, children }: { id: string; open: boolean; onToggle: () => void; icon: typeof Check; title: string; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className={clsx("rv-sec", open && "open")} id={`rv-${id}`} aria-label={title}>
      <header>
        <button className="rv-sec-toggle" onClick={onToggle} aria-expanded={open} aria-controls={`rv-${id}-body`}>
          <ChevronRight size={13} className={clsx("chev", open && "open")} />
          <I size={14} strokeWidth={1.75} />
          <h3>{title}</h3>
        </button>
        <span className="spacer" />
        {aside}
      </header>
      {open && <div id={`rv-${id}-body`}>{children}</div>}
    </section>
  );
}

export function ManualCard({ n, m, onToggle, readOnly }: { n: number; m: ManualTest; onToggle: () => void; readOnly?: boolean }) {
  const [open, setOpen] = useState(n === 1 && !m.doneAt);
  const done = !!m.doneAt;
  return (
    <div className={clsx("rv-manual", done && "done")}>
      <div className="rv-m-head">
        <button className={clsx("check-box", done && "on")} onClick={onToggle} disabled={readOnly} role="checkbox" aria-checked={done} aria-label={`${m.title} — ${done ? "done" : "to do"}`}>
          {done && <Check size={11} strokeWidth={2.5} />}
        </button>
        <button className="rv-m-title" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <span className="num">#{n}</span>
          <span className="tt">{m.title}</span>
          {m.platform && <span className="plat" title={m.platform}>{m.platform}</span>}
          <ChevronRight size={13} className={clsx("chev", open && "open")} />
        </button>
      </div>
      {open && (
        <div className="rv-m-body">
          {m.why && <p className="rv-m-why">{m.why}</p>}
          <div className="rv-m-cols">
            <div>
              <h4>Setup</h4>
              <ul>{(m.setup.length ? m.setup : ["Nothing special."]).map((x) => <li key={x}>{x}</li>)}</ul>
            </div>
            <div>
              <h4>Steps</h4>
              <ol>{m.steps.map((x) => <li key={x}>{x}</li>)}</ol>
            </div>
            <div>
              <h4>Expected</h4>
              <ul className="exp">{m.expect.map((x) => <li key={x}>{x}</li>)}</ul>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
