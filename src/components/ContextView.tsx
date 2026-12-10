import clsx from "clsx";
import { ChevronRight, RotateCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { rpc } from "../api";
import { useQuery, useStore } from "../store";
import type { Session } from "../types";

interface Category {
  id: string;
  name: string;
  tokens: number;
  kind: "used" | "deferred" | "buffer" | "free";
  isDeferred?: boolean;
}

export interface ContextUsage {
  at: number;
  live: boolean;
  model?: string;
  totalTokens: number;
  maxTokens: number;
  rawMaxTokens?: number;
  autoCompactThreshold?: number;
  autoCompactEnabled?: boolean;
  autocompactSource?: string;
  categories: Category[];
  memoryFiles?: { path: string; type?: string; tokens: number }[];
  agents?: { agentType?: string; name?: string; source?: string; tokens: number }[];
  mcpServers?: { server: string; tools: number; loaded: number; tokens: number }[];
  skills?: { count?: number; tokens?: number };
}

/** The windows offered, in tokens; "auto" is Claude Code's own tuning for the model. */
export const COMPACT_WINDOWS: { value: "auto" | number; label: string }[] = [
  { value: 200_000, label: "200k" },
  { value: 400_000, label: "400k" },
  { value: 600_000, label: "600k" },
  { value: 800_000, label: "800k" },
  { value: "auto", label: "Auto (Claude Code)" },
];

/** Category colours: one hue per kind of thing that loads, greys for what is not context yet. */
const COLORS: Record<string, string> = {
  messages: "var(--blue)",
  system_tools: "#e8743b",
  mcp_tools: "#14a38b",
  mcp_instructions: "#7a6ff0",
  system_prompt: "var(--amber)",
  skills: "#c2569b",
  memory_files: "#8a7a5c",
  custom_agents: "#5c7a8a",
};
const colorOf = (c: Category) => (c.kind === "free" ? "var(--bg-muted)" : c.kind !== "used" ? "var(--line-strong)" : (COLORS[c.id] ?? "var(--fg-4)"));

export const fmtTokens = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${+(n / 1000).toFixed(1)}k` : `${n}`);
const pct = (n: number, of: number) => (of > 0 ? `${((n / of) * 100).toFixed(1)}%` : "—");
const fileName = (p: string) => p.split("/").slice(-2).join("/");

/** The session's context breakdown, refreshed when a turn ends and when a process starts. */
export function useContextUsage(ws: Session) {
  const q = useQuery<ContextUsage | null>("session.context", { id: ws.id }, { live: false, reloadOn: (e) => e.type === "context" && e.sessionId === ws.id });
  const { reload } = q;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else reload();
  }, [ws.status, reload]);
  return q;
}

const usedPct = (c: ContextUsage) => Math.round((c.totalTokens / (c.maxTokens || 1)) * 100);

/** The "Context  34% ▬" row of the session details; unfolds the breakdown below it. */
export function ContextRow({ c, open, onToggle }: { c: ContextUsage | null | undefined; open: boolean; onToggle: () => void }) {
  const p = c ? usedPct(c) : null;
  return (
    <button className="sd-row sd-btn ctx-row" onClick={onToggle} aria-label="Context usage" aria-expanded={open}>
      <span>Context</span>
      <ChevronRight size={13} className={clsx("ctx-row-chev", open && "open")} />
      <span className="grow" />
      <span className="muted">{p == null ? "—" : `${p}%`}</span>
      <span className="ctx-mini" aria-hidden>
        <i style={{ width: `${Math.min(100, p ?? 0)}%` }} />
      </span>
    </button>
  );
}

/**
 * What fills the session's context window, as Claude Code counts it: a bar, the breakdown by
 * category, and the autocompact window.
 */
export function ContextView({ q }: { q: ReturnType<typeof useContextUsage> }) {
  const { snap } = useStore();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const { reload } = q;

  const setting = snap.settings.autoCompactWindow ?? 400_000;
  const changeWindow = async (raw: string) => {
    setSaving(true);
    try {
      await rpc("settings.set", { key: "autoCompactWindow", value: raw === "auto" ? "auto" : Number(raw) });
    } finally {
      setSaving(false);
    }
  };

  const c = q.data;
  const max = c?.maxTokens ?? 0;
  const used = c?.categories.filter((x) => x.kind === "used") ?? [];
  const reserve = c?.categories.filter((x) => x.kind !== "used") ?? [];
  const bar = c?.categories.filter((x) => (x.kind === "used" || x.kind === "buffer") && x.tokens > 0) ?? [];
  const toggle = (k: string) => setOpen((o) => ({ ...o, [k]: !o[k] }));

  return (
    <div className="ctx">
      <div className="ctx-head">
        <div className="ctx-title">
          {c && <b>{`${usedPct(c)}% used`}</b>}
          {c && (
            <span className="muted">
              {fmtTokens(c.totalTokens)} / {fmtTokens(max)}
            </span>
          )}
        </div>
        <button className="icon-btn sm" onClick={() => reload()} disabled={q.loading} aria-label="Refresh" title="Refresh">
          <RotateCw size={13} className={clsx(q.loading && "spin")} />
        </button>
      </div>

      {c ? (
        <div className="ctx-bar" role="img" aria-label={`${fmtTokens(c.totalTokens)} of ${fmtTokens(max)} tokens used`}>
          {bar.map((x) => (
            <i key={x.id} style={{ width: `${(x.tokens / (max || 1)) * 100}%`, background: colorOf(x) }} title={`${x.name}: ${fmtTokens(x.tokens)}`} />
          ))}
        </div>
      ) : (
        <div className="ctx-bar" />
      )}

      <label className="ctx-window">
        <span>Autocompact at</span>
        <select className="is-select" value={String(setting)} onChange={(e) => changeWindow(e.target.value)} disabled={saving} aria-label="Autocompact window">
          {COMPACT_WINDOWS.map((w) => (
            <option key={String(w.value)} value={String(w.value)}>
              {w.label}
            </option>
          ))}
          {!COMPACT_WINDOWS.some((w) => String(w.value) === String(setting)) && <option value={String(setting)}>{fmtTokens(Number(setting))}</option>}
        </select>
      </label>
      <p className="ctx-note">
        A smaller window uses less of your limit: Claude summarizes older messages sooner.
        {c?.autoCompactThreshold ? ` This session compacts near ${fmtTokens(c.autoCompactThreshold)}.` : ""}
        {c?.autoCompactEnabled === false ? " Autocompact is off in your Claude Code settings." : ""}
        {c && c.live === false ? " A change applies from the next message." : ""}
      </p>

      {q.error && <p className="ctx-empty">{q.error}</p>}
      {!c && !q.loading && !q.error && <p className="ctx-empty">The breakdown appears once Claude has started in this session.</p>}

      {c && (
        <>
          <ul className="ctx-rows" aria-label="Used">
            {used.map((x) => (
              <li key={x.id}>
                <i style={{ background: colorOf(x) }} />
                <span className="grow">{x.name}</span>
                <span className="n">{fmtTokens(x.tokens)}</span>
                <span className="p">{pct(x.tokens, max)}</span>
              </li>
            ))}
          </ul>
          <ul className="ctx-rows dim" aria-label="Reserved and free">
            {reserve.map((x) => (
              <li key={x.id}>
                <i style={{ background: colorOf(x) }} />
                <span className="grow">{x.name}</span>
                <span className="n">{fmtTokens(x.tokens)}</span>
                <span className="p">{x.isDeferred ? "—" : pct(x.tokens, max)}</span>
              </li>
            ))}
          </ul>

          <div className="ctx-groups">
            {!!c.mcpServers?.length && (
              <Group label="MCP tools" count={c.mcpServers.reduce((n, s) => n + s.tools, 0)} open={!!open.mcp} onToggle={() => toggle("mcp")}>
                {c.mcpServers.map((s) => (
                  <li key={s.server}>
                    <span className="grow">{s.server}</span>
                    <span className="n" title={`${s.loaded} of ${s.tools} loaded`}>
                      {s.tools} tools
                    </span>
                    <span className="p">{fmtTokens(s.tokens)}</span>
                  </li>
                ))}
              </Group>
            )}
            {!!c.memoryFiles?.length && (
              <Group label="Memory files" count={c.memoryFiles.length} open={!!open.mem} onToggle={() => toggle("mem")}>
                {c.memoryFiles.map((f) => (
                  <li key={f.path} title={f.path}>
                    <span className="grow mono">{fileName(f.path)}</span>
                    <span className="p">{fmtTokens(f.tokens)}</span>
                  </li>
                ))}
              </Group>
            )}
            {!!c.agents?.length && (
              <Group label="Custom agents" count={c.agents.length} open={!!open.agents} onToggle={() => toggle("agents")}>
                {c.agents.map((a, i) => (
                  <li key={i}>
                    <span className="grow">{a.agentType ?? a.name}</span>
                    <span className="p">{fmtTokens(a.tokens)}</span>
                  </li>
                ))}
              </Group>
            )}
            {!!c.skills?.count && (
              <div className="ctx-group-h static">
                <span className="grow">Skills</span>
                <span className="n">{c.skills.count}</span>
              </div>
            )}
          </div>
          {c.model && <p className="ctx-foot muted">{c.model}{c.live ? "" : " · last reported"}</p>}
        </>
      )}
    </div>
  );
}

function Group({ label, count, open, onToggle, children }: { label: string; count: number; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <div className="ctx-group">
      <button className="ctx-group-h" onClick={onToggle} aria-expanded={open}>
        <ChevronRight size={13} className={clsx("chev", open && "open")} />
        <span className="grow">{label}</span>
        <span className="n">{count}</span>
      </button>
      {open && <ul className="ctx-rows sub">{children}</ul>}
    </div>
  );
}
