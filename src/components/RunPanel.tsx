import clsx from "clsx";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { ChevronDown, FolderGit2, GitBranch, Globe, Play, Square, SquareTerminal, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { onEvent, rpc } from "../api";
import { relTime } from "../lib";
import { useQuery, useStore } from "../store";
import { localUrlIn, openSide, urlOfResource } from "../sideBus";
import type { Env, Family, RunTarget, Session } from "../types";

const prettyResource = (r: string | null) => (r ? r.replace(/^port:/, "port ").replace(/^script:/, "") : "");

/**
 * A Terminal tab of the side panel. Attached to an environment, it is a real terminal on it;
 * not yet, it offers to run the app or open a shell in this session's checkout, and lists what
 * else runs. Environments live in the daemon, so they keep running when the window closes.
 */
export function TerminalTab({ ws, family, envId }: { ws: Session; family: Family; envId?: string }) {
  const { snap, act } = useStore();
  const env = envId ? snap.envs.find((e) => e.id === envId) : undefined;
  const others = snap.envs.filter((e) => e.sessionId !== ws.id);

  const openShell = async () => {
    const r = await act(rpc<{ id: string }>("run.start", { sessionId: ws.id, command: "", label: "Shell" }));
    if (r) openSide(ws.id, { kind: "terminal", envId: r.id });
  };

  if (envId) {
    return (
      <div className="side-term">
        <TerminalView key={envId} envId={envId} env={env} onStop={() => act(rpc("run.stop", { id: envId }))} onUrl={env?.kind === "run" && !urlOfResource(env.resource) ? (url) => openSide(ws.id, { kind: "browser", url, envId }) : undefined} />
      </div>
    );
  }
  return (
    <div className="run">
      <RunLauncher ws={ws} family={family} shortcut />
      <button className="btn sm run-shell" onClick={openShell}>
        <SquareTerminal size={12} /> Open a shell here
      </button>
      <div className="run-envs">
        <div className="run-envs-label">Other environments</div>
        {others.length === 0 && <div className="run-none">Nothing else is running.</div>}
        {others.map((e) => (
          <div key={e.id} className="run-env">
            <span className="live-dot" />
            <div className="re-body">
              <div className="re-title">{e.sessionTitle ?? e.label}</div>
              <div className="re-sub">{[e.branch, prettyResource(e.resource) || e.command, relTime(e.startedAt)].filter(Boolean).join(" · ")}</div>
            </div>
            <button className="btn sm" onClick={() => act(rpc("run.stop", { id: e.id }))}>
              Stop
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Pick a run target and start or stop the app in this session's checkout (its worktree or the
 * repo's current branch). Shared by the Run panel and the Review phase.
 */
export function RunLauncher({ ws, family, shortcut, onStarted }: { ws: Session; family: Family; shortcut?: boolean; onStarted?: () => void }) {
  const { snap, act } = useStore();
  const targetsQ = useQuery<RunTarget[]>("run.targets", { sessionId: ws.id }, { live: false });
  const targets = targetsQ.data ?? [];
  const [targetIdx, setTargetIdx] = useState(0);
  const [custom, setCustom] = useState("");
  const target: RunTarget | undefined = targets[targetIdx];

  const mine = snap.envs.find((e) => e.sessionId === ws.id && e.kind === "run");
  const others = snap.envs.filter((e) => e.sessionId !== ws.id);
  const resource = mine?.resource ?? target?.resource ?? null;
  const conflict = !mine && target?.resource ? others.find((e) => e.resource === target.resource) : undefined;
  const where = ws.workspace === "worktree" ? (ws.worktreePath?.split("/").slice(-2).join("/") ?? "worktree") : `${family.repo ?? "repo"} · current checkout`;

  // Started: its console in a Terminal tab, and a web app's page in the in-app browser.
  const start = async (t: { label: string; command: string; resource: string | null }, env?: Record<string, string>) => {
    const r = await act(rpc<{ id: string }>("run.start", { sessionId: ws.id, command: t.command, label: t.label, resource: t.resource, kind: "run", env }));
    if (!r) return;
    const url = urlOfResource(t.resource);
    openSide(ws.id, { kind: "terminal", envId: r.id, focus: !url });
    if (url) openSide(ws.id, { kind: "browser", url, envId: r.id });
    onStarted?.();
  };
  const runParallel = async () => {
    if (!target) return;
    const { port } = await rpc<{ port: number }>("run.freePort");
    await start({ label: `${target.label} · port ${port}`, command: target.command, resource: `port:${port}` }, { PORT: String(port) });
  };

  useEffect(() => {
    if (!shortcut) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && !e.ctrlKey && e.key.toLowerCase() === "r" && !mine && !conflict && target && !document.querySelector(".overlay")) {
        e.preventDefault();
        start(target);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <>
      <div className="run-target">
        {targets.length > 0 ? (
          <>
            <div className="run-row">
              <label className="run-select">
                <select value={targetIdx} onChange={(e) => setTargetIdx(Number(e.target.value))} disabled={!!mine} aria-label="Run target">
                  {targets.map((t, i) => (
                    <option key={t.label + i} value={i}>
                      {t.label}
                    </option>
                  ))}
                </select>
                <ChevronDown size={13} />
              </label>
              {mine ? (
                <button className="btn sm" onClick={() => act(rpc("run.stop", { id: mine.id }))}>
                  <Square size={10} fill="currentColor" /> Stop
                </button>
              ) : (
                <button className="btn sm primary" disabled={!!conflict || !target} onClick={() => target && start(target)}>
                  <Play size={11} fill="currentColor" /> Run {shortcut && <kbd style={{ color: "inherit", opacity: 0.6 }}>⌘R</kbd>}
                </button>
              )}
            </div>
            <div className="run-cmd">
              <span className="dollar">$</span>
              {mine?.command ?? target?.command}
            </div>
          </>
        ) : (
          <>
            <div className="run-none">{targetsQ.loading ? "Looking for run commands…" : "No run command found. Add a `run:` list to buli.yaml, a `dev` script to package.json, or type a command."}</div>
            <div className="run-row">
              <input className="run-custom" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="pnpm dev" aria-label="Command to run" onKeyDown={(e) => e.key === "Enter" && custom.trim() && start({ label: custom.trim(), command: custom.trim(), resource: null })} />
              <button className="btn sm primary" disabled={!custom.trim() || !!mine} onClick={() => start({ label: custom.trim(), command: custom.trim(), resource: null })}>
                <Play size={11} fill="currentColor" /> Run
              </button>
            </div>
          </>
        )}
        <div className="run-where">
          {ws.workspace === "local" ? <GitBranch size={12} /> : <FolderGit2 size={12} />}
          <span>{where}</span>
          {ws.branch && <span className="muted">· {ws.branch}</span>}
          <span className="spacer" />
          <span className="muted">{prettyResource(resource)}</span>
        </div>
        {mine && (
          <div className="run-status">
            <span className="live-dot" /> Running since {relTime(mine.startedAt)}
            <span className="spacer" />
            {urlOfResource(mine.resource) && (
              <button className="btn sm" onClick={() => openSide(ws.id, { kind: "browser", url: urlOfResource(mine.resource), envId: mine.id, focus: true })}>
                <Globe size={12} /> Open in browser
              </button>
            )}
            <button className="btn sm" onClick={() => openSide(ws.id, { kind: "terminal", envId: mine.id, focus: true })}>
              Show output
            </button>
          </div>
        )}
      </div>

      {conflict && target && (
        <div className="run-conflict" role="alert">
          <div className="rc-head">
            <TriangleAlert size={13} />
            <span>
              <b>{prettyResource(conflict.resource)}</b> is used by <b>{conflict.sessionTitle ?? conflict.label}</b>
            </span>
          </div>
          <div className="rc-actions">
            <button
              className="btn sm"
              onClick={async () => {
                await act(rpc("run.stop", { id: conflict.id }));
                start(target);
              }}
            >
              Stop it and run here
            </button>
            <button className="btn sm" onClick={runParallel} title="Starts with PORT set to a free port">
              Run in parallel on a free port
            </button>
          </div>
        </div>
      )}
    </>
  );
}

const TERM_FONT = '"JetBrains Mono Variable", ui-monospace, Menlo, monospace';

/** The terminal is always dark, whatever the app's theme: a calm palette, readable ANSI colours. */
const TERM_THEME = {
  background: "#111318",
  foreground: "#d4d7dd",
  cursor: "#e8eaed",
  cursorAccent: "#111318",
  selectionBackground: "#3a4256",
  selectionInactiveBackground: "#2a3040",
  scrollbarSliderBackground: "rgba(255,255,255,0.10)",
  scrollbarSliderHoverBackground: "rgba(255,255,255,0.18)",
  scrollbarSliderActiveBackground: "rgba(255,255,255,0.24)",
  black: "#1b1e25",
  red: "#f07178",
  green: "#9ccc65",
  yellow: "#e6c07b",
  blue: "#6cb6ff",
  magenta: "#c792ea",
  cyan: "#56d4dd",
  white: "#c8ccd4",
  brightBlack: "#5c6370",
  brightRed: "#ff8a91",
  brightGreen: "#b5e07f",
  brightYellow: "#f2d38f",
  brightBlue: "#8fc8ff",
  brightMagenta: "#d9acf5",
  brightCyan: "#7fe3ea",
  brightWhite: "#f4f5f7",
};

/**
 * A real terminal (xterm.js) attached to a daemon-owned pseudo-terminal: replays, then follows.
 * `onUrl` gets the first local URL the output prints (a dev server's address), once.
 */
export function TerminalView({ envId, env, onStop, onUrl }: { envId: string; env?: Env; onStop: () => void; onUrl?: (url: string) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<{ running: boolean; code: number | null }>({ running: env ? env.status === "running" : true, code: env?.exitCode ?? null });
  const [command, setCommand] = useState(env?.command);
  const urlCb = useRef(onUrl);
  urlCb.current = onUrl;

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const term = new XTerm({
      fontFamily: TERM_FONT,
      fontSize: 12.5,
      lineHeight: 1.3,
      letterSpacing: 0,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorWidth: 2,
      convertEol: false,
      scrollback: 10000,
      allowTransparency: false,
      drawBoldTextInBrightColors: true,
      minimumContrastRatio: 1,
      theme: TERM_THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    let last = 0;
    let disposed = false;
    const doFit = () => {
      try {
        fit.fit();
        rpc("run.resize", { id: envId, cols: term.cols, rows: term.rows }).catch(() => {});
      } catch {
        /* not visible yet */
      }
    };
    const ro = new ResizeObserver(doFit);
    ro.observe(el);
    // xterm measures one cell when it opens: the web font must be there by then, or every
    // character is laid out on the fallback font's width.
    document.fonts
      .load(`12.5px ${TERM_FONT}`)
      .catch(() => {})
      .finally(() => {
        if (disposed) return;
        term.open(el);
        doFit();
      });

    const pending: { n: number; data: string }[] = [];
    let replayed = false;
    let found = false;
    let recent = "";
    const write = (n: number, data: string) => {
      if (n <= last) return;
      last = n;
      term.write(data);
      if (!found && urlCb.current) {
        recent = (recent + data).slice(-4000);
        const url = localUrlIn(recent);
        if (url) {
          found = true;
          urlCb.current(url);
        }
      }
    };
    const off = onEvent((e) => {
      if (e.envId !== envId) return;
      if (e.type === "term") {
        const chunk = { n: e.n as number, data: e.data as string };
        replayed ? write(chunk.n, chunk.data) : pending.push(chunk);
      } else if (e.type === "term-exit") setStatus({ running: false, code: (e.code as number) ?? null });
    });
    rpc<{ chunks: { n: number; data: string }[]; env: Env | null }>("run.output", { id: envId, after: 0 }).then((r) => {
      if (disposed) return;
      for (const c of r.chunks) write(c.n, c.data);
      replayed = true;
      for (const c of pending) write(c.n, c.data);
      if (r.env) {
        setStatus({ running: r.env.status === "running", code: r.env.exitCode });
        setCommand(r.env.command);
      }
    });
    const input = term.onData((data) => rpc("run.write", { id: envId, data }).catch(() => {}));
    return () => {
      disposed = true;
      off();
      input.dispose();
      ro.disconnect();
      term.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [envId]);

  return (
    <div className="term-wrap">
      <div className="term-bar">
        <span className={clsx("live-dot", !status.running && "off")} />
        <span className="term-cmd">{command || "shell"}</span>
        <span className="spacer" />
        {status.running ? (
          <button className="btn sm" onClick={onStop}>
            <Square size={10} fill="currentColor" /> Stop
          </button>
        ) : (
          <span className="muted">exited{status.code != null ? ` · code ${status.code}` : ""}</span>
        )}
      </div>
      <div className="term-host" ref={host} aria-label="Terminal output" />
    </div>
  );
}
