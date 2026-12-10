import clsx from "clsx";
import { Camera, Check, ChevronDown, House, Maximize, Moon, Sun, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openSimSocket, rpc } from "../api";
import { attachTo } from "../attachBus";
import { clampPanel, fitSize, groupDevices, specialKey, streamWidth, toNormalized, wheelPoint, zoomStep, PANEL_DEFAULT, type SimDevice, type SimDevices, type SimStatus, type Size } from "../sim";
import { useQuery, useStore } from "../store";
import type { Attachment, Session } from "../types";

/** What the screen area shows once a device is connected to the session. */
type Link = { state: "connecting" } | { state: "live" } | { state: "stopped" } | { state: "error"; message: string };

/**
 * The iOS simulator of a Development session, beside the chat: its screen live, driven with the
 * mouse and the keyboard. Claude drives the same device with its `sim_*` tools, so what it does
 * shows up here. The daemon owns the device; this panel is a view on it and can come and go.
 */
export function SimulatorPanel({ ws, active, width, onWidth, onOpenSession, embedded }: { ws: Session; active: boolean; width?: number; onWidth?: (w: number) => void; onOpenSession: (id: string) => void; /** In a tab of the side panel, which sets its width. */ embedded?: boolean }) {
  const { snap, act, toast } = useStore();
  const claim = snap.sims?.find((s) => s.sessionId === ws.id);
  const status = useQuery<SimStatus>("sim.status", {}, { live: false });
  const available = status.data?.available === true;
  const devicesQ = useQuery<SimDevices>(available ? "sim.devices" : null, { sessionId: ws.id }, { live: false });
  const devices = devicesQ.data?.devices ?? [];
  const [picker, setPicker] = useState(false);
  /** A device being connected (and started, when it was stopped). */
  const [starting, setStarting] = useState<{ name: string; boot: boolean } | null>(null);
  const [link, setLink] = useState<Link>({ state: "connecting" });
  const [device, setDevice] = useState<Size>({ w: 0, h: 0 });
  const [stage, setStage] = useState<Size>({ w: 0, h: 0 });
  /** 1 = fitted to the panel. */
  const [zoom, setZoom] = useState(1);
  const [appearance, setAppearance] = useState<"light" | "dark" | null>(null);
  const [agentAt, setAgentAt] = useState(0);
  const [, tick] = useState(0);
  const [dragW, setDragW] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);

  const socket = useRef<WebSocket | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  /** Hidden field that holds the keyboard focus while the user types on the device. */
  const keys = useRef<HTMLTextAreaElement>(null);
  const stageEl = useRef<HTMLDivElement>(null);
  const pickerEl = useRef<HTMLDivElement>(null);
  const down = useRef(false);
  const wheel = useRef<{ start: { x: number; y: number }; dx: number; dy: number; timer: number } | null>(null);
  const lastEscape = useRef(0);

  const send = useCallback((m: Record<string, unknown>) => {
    const s = socket.current;
    if (s && s.readyState === WebSocket.OPEN) s.send(JSON.stringify(m));
  }, []);

  // The device list changes when a device is claimed or freed, here or in another session.
  const claims = (snap.sims ?? []).map((s) => `${s.udid}:${s.sessionId}`).join(",");
  const reloadDevices = devicesQ.reload;
  useEffect(() => {
    if (available && active) reloadDevices();
  }, [claims, available, active, reloadDevices]);

  // ---- The stream: open while the panel is visible and the session holds a device. It waits
  // for the availability check, so that the canvas is on screen when the first frame arrives.
  const udid = claim?.udid;
  useEffect(() => {
    if (!udid || !active || starting || !available) return;
    let closed = false;
    let retry = 0;
    setLink({ state: "connecting" });
    const ws_ = openSimSocket(ws.id);
    socket.current = ws_;
    let ended: Link["state"] | "released" | null = null;
    ws_.onmessage = async (m) => {
      if (typeof m.data !== "string") {
        // A frame. Drawn at its own size; CSS scales the canvas to the panel.
        try {
          const bitmap = await createImageBitmap(m.data as Blob);
          const c = canvas.current;
          if (c && !closed) {
            if (c.width !== bitmap.width || c.height !== bitmap.height) {
              c.width = bitmap.width;
              c.height = bitmap.height;
            }
            c.getContext("2d")?.drawImage(bitmap, 0, 0);
            c.dataset.frames = String(Number(c.dataset.frames ?? 0) + 1);
          }
          bitmap.close();
        } catch {
          /* a frame that does not decode is skipped; the next one replaces it */
        }
        return;
      }
      let e: { e?: string; w?: number; h?: number; message?: string };
      // (a "warning" is an input the device refused, e.g. an accent that could not be pasted)
      try {
        e = JSON.parse(m.data);
      } catch {
        return;
      }
      if (e.e === "ready" || e.e === "geometry") {
        setDevice({ w: e.w ?? 0, h: e.h ?? 0 });
        if (e.e === "ready") setLink({ state: "live" });
      } else if (e.e === "agent") setAgentAt(Date.now());
      else if (e.e === "warning" && e.message) toast(e.message);
      // Disconnected on purpose: the claim leaves the snapshot in a moment, nothing to report.
      else if (e.e === "released") ended = "released";
      else if (e.e === "stopped") {
        ended = "stopped";
        setLink({ state: "stopped" });
      } else if (e.e === "error") {
        ended = "error";
        setLink({ state: "error", message: e.message ?? "The simulator could not be reached." });
        // An Xcode the bridge does not know: the whole panel says so.
        status.reload();
      }
    };
    ws_.onclose = () => {
      if (closed || ended) return;
      // The daemon restarted or the connection dropped: the device is still ours, look again.
      setLink({ state: "connecting" });
      retry = window.setTimeout(() => setAttempt((n) => n + 1), 900);
    };
    return () => {
      closed = true;
      clearTimeout(retry);
      down.current = false;
      socket.current = null;
      ws_.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.id, udid, active, starting, available, attempt]);

  // ---- Layout: the size of the stage, and from it the size of the screen.
  useEffect(() => {
    const el = stageEl.current;
    if (!el) return;
    const measure = () => setStage({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [link.state, active]);

  const fitted = useMemo(() => fitSize(stage, device), [stage, device]);
  const shown = { w: Math.round(fitted.w * zoom), h: Math.round(fitted.h * zoom) };
  const live = !!claim && link.state === "live" && !starting;

  // Ask for no more pixels than the screen covers.
  const wanted = live && shown.w > 0 ? streamWidth(shown.w, window.devicePixelRatio || 1, device.w) : 0;
  useEffect(() => {
    if (wanted > 0) send({ t: "size", w: wanted });
  }, [wanted, send]);

  useEffect(() => {
    if (!live) return;
    setAppearance(null);
    rpc<{ appearance: string }>("sim.appearance", { sessionId: ws.id })
      .then((r) => setAppearance(r.appearance === "dark" ? "dark" : r.appearance === "light" ? "light" : null))
      .catch(() => {});
  }, [live, ws.id, udid]);

  // "Claude is using the simulator" fades a moment after its last action.
  const agentActive = Date.now() - agentAt < 2500;
  useEffect(() => {
    if (!agentActive) return;
    const t = window.setTimeout(() => tick((n) => n + 1), 2600 - (Date.now() - agentAt));
    return () => clearTimeout(t);
  }, [agentAt, agentActive]);

  // ---- Device picker
  useEffect(() => {
    if (!picker) return;
    reloadDevices();
    const away = (e: MouseEvent) => !pickerEl.current?.contains(e.target as Node) && setPicker(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setPicker(false);
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", esc);
    };
  }, [picker, reloadDevices]);

  const connect = async (d: SimDevice) => {
    setPicker(false);
    if (d.udid === claim?.udid && link.state === "live") return;
    setStarting({ name: d.name, boot: d.state !== "booted" });
    setZoom(1);
    try {
      await rpc("sim.connect", { sessionId: ws.id, udid: d.udid });
    } catch (e) {
      toast((e as Error).message);
      // The failure may be an unsupported Xcode: the status says so.
      status.reload();
    } finally {
      setStarting(null);
      reloadDevices();
    }
  };
  const disconnect = () => {
    setPicker(false);
    act(rpc("sim.disconnect", { sessionId: ws.id }));
  };
  const shutdown = () => {
    setPicker(false);
    act(rpc("sim.shutdown", { sessionId: ws.id }));
  };

  // ---- Actions
  const screenshot = async () => {
    const a = await act(rpc<Attachment>("sim.screenshot", { sessionId: ws.id }));
    if (!a) return;
    if (attachTo(ws.id, [a])) toast("Screenshot added to your message");
    else toast("Screenshot saved — open the conversation to attach it");
  };
  const toggleAppearance = async () => {
    const next = appearance === "dark" ? "light" : "dark";
    const r = await act(rpc<{ appearance: string }>("sim.appearance", { sessionId: ws.id, value: next }));
    if (r) setAppearance(next);
  };

  // ---- Touch
  const point = (e: { clientX: number; clientY: number }) => toNormalized(e.clientX, e.clientY, canvas.current!.getBoundingClientRect());
  const endWheel = () => {
    const w = wheel.current;
    if (!w) return;
    clearTimeout(w.timer);
    wheel.current = null;
    send({ t: "touch", phase: "up", ...wheelPoint(w.start, w.dx, w.dy, canvas.current?.getBoundingClientRect() ?? { width: 0, height: 0 }) });
  };
  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    endWheel();
    // Without this the click would take the focus away from the field again.
    e.preventDefault();
    keys.current?.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    down.current = true;
    send({ t: "touch", phase: "down", ...point(e) });
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (down.current) send({ t: "touch", phase: "move", ...point(e) });
  };
  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!down.current) return;
    down.current = false;
    send({ t: "touch", phase: "up", ...point(e) });
  };
  // The wheel (or two fingers on the trackpad) drags a finger across the screen.
  const onWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (down.current || e.ctrlKey || e.metaKey) return;
    const rect = canvas.current!.getBoundingClientRect();
    let w = wheel.current;
    if (!w) {
      w = { start: toNormalized(e.clientX, e.clientY, rect), dx: 0, dy: 0, timer: 0 };
      wheel.current = w;
      send({ t: "touch", phase: "down", ...w.start });
    }
    w.dx += e.deltaX;
    w.dy += e.deltaY;
    send({ t: "touch", phase: "move", ...wheelPoint(w.start, w.dx, w.dy, rect) });
    clearTimeout(w.timer);
    w.timer = window.setTimeout(endWheel, 140);
  };

  // ---- Keyboard: while the hidden field has the focus (a click on the screen gives it).
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && !e.nativeEvent.isComposing) {
      // Escape goes to the device; twice in a row gives the keyboard back to Buli.
      if (Date.now() - lastEscape.current < 600) {
        keys.current?.blur();
        return;
      }
      lastEscape.current = Date.now();
    }
    const usage = specialKey({ key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, isComposing: e.nativeEvent.isComposing });
    if (usage === null) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) send({ t: "key", usage, down: true });
  };
  const onKeyUp = (e: React.KeyboardEvent) => {
    const usage = specialKey({ key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey });
    if (usage === null) return;
    e.preventDefault();
    send({ t: "key", usage, down: false });
  };
  // Text is whatever lands in the field: a key, a composed accent, an emoji, a paste.
  const flushText = () => {
    const el = keys.current;
    if (!el || !el.value) return;
    send({ t: "text", text: el.value });
    el.value = "";
  };
  const onInput = (e: React.FormEvent<HTMLTextAreaElement>) => {
    if (!(e.nativeEvent as InputEvent).isComposing) flushText();
  };

  // ---- Resizing the panel from its left edge
  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width ?? PANEL_DEFAULT;
    let w = startW;
    const move = (ev: PointerEvent) => {
      w = clampPanel(startW + (startX - ev.clientX), window.innerWidth);
      setDragW(w);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDragW(null);
      onWidth?.(w);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const { running, available: stoppedDevices } = groupDevices(devices);
  const suggested = devices.find((d) => d.udid === devicesQ.data?.suggested);
  const blocked = devices.find((d) => d.udid === devicesQ.data?.blocked);
  const mine = devices.find((d) => d.udid === claim?.udid);
  const title = starting?.name ?? claim?.name;
  const runtime = starting ? null : (claim?.runtime ?? null);

  const row = (d: SimDevice) => {
    const held = d.heldBy && d.heldBy.sessionId !== ws.id ? d.heldBy : null;
    return (
      <button key={d.udid} role="menuitem" className={clsx("menu-item sim-dev", held && "disabled")} disabled={!!held} onClick={() => connect(d)} title={held ? `Held by “${held.title}”` : d.state === "shutdown" ? `Start ${d.name}` : d.name}>
        <span className="sim-check">{d.udid === claim?.udid && <Check size={13} strokeWidth={2} />}</span>
        <span className="sim-dev-name">{d.name}</span>
        <span className="r">{held ? `In use · ${held.title}` : d.runtime}</span>
      </button>
    );
  };

  let body: React.ReactNode;
  if (status.loading) body = <div className="sim-note">Checking for Xcode…</div>;
  else if (!available)
    body = (
      <div className="sim-empty">
        <b>iOS Simulator is unavailable</b>
        {status.data?.reason ?? status.error ?? "Xcode could not be checked."}
        {status.data?.detail && <pre className="sim-detail">{status.data.detail}</pre>}
        <div className="sim-acts">
          <button className="btn" onClick={() => rpc("sim.status", { recheck: true }).finally(status.reload)}>
            Check again
          </button>
        </div>
      </div>
    );
  else if (starting)
    body = (
      <div className="sim-card">
        <span className="spin-dot sim-ring" />
        <b>{starting.boot ? `Starting ${starting.name}…` : `Connecting to ${starting.name}…`}</b>
        {starting.boot && "The first start of a device can take up to a minute."}
      </div>
    );
  else if (!claim) {
    if (devicesQ.loading && !devicesQ.data) body = <div className="sim-note">Looking for simulators…</div>;
    else if (devicesQ.error)
      body = (
        <div className="sim-empty">
          <b>Simulators could not be listed</b>
          {devicesQ.error}
          <div className="sim-acts">
            <button className="btn" onClick={devicesQ.reload}>
              Try again
            </button>
          </div>
        </div>
      );
    else if (!suggested && blocked?.heldBy)
      body = (
        <div className="sim-empty">
          <b>{blocked.name} is in use</b>
          It is held by <em>{blocked.heldBy.title}</em>. One session drives a simulator at a time.
          <div className="sim-acts">
            <button className="btn primary" onClick={() => setPicker(true)}>
              Choose another device
            </button>
            <button className="btn" onClick={() => onOpenSession(blocked.heldBy!.sessionId)}>
              Open session
            </button>
          </div>
        </div>
      );
    else if (devices.length === 0)
      body = (
        <div className="sim-empty">
          <b>No iOS simulator found</b>
          Add an iOS simulator in Xcode (Settings › Components), then check again.
          <div className="sim-acts">
            <button className="btn" onClick={devicesQ.reload}>
              Check again
            </button>
          </div>
        </div>
      );
    else
      body = (
        <div className="sim-empty">
          <b>No simulator connected</b>
          Connect a simulator to see the app and drive it from this session. Claude can use it too.
          <div className="sim-acts">
            {suggested && (
              <button className="btn primary" onClick={() => connect(suggested)}>
                {suggested.state === "booted" ? "Connect" : "Start"} {suggested.name}
              </button>
            )}
            <button className={clsx("btn", !suggested && "primary")} onClick={() => setPicker(true)}>
              {suggested ? "Choose another device" : "Choose a device"}
            </button>
          </div>
          {suggested && (
            <div className="sim-hint">
              {suggested.name} · {suggested.runtime} {suggested.state === "booted" ? "is already running." : "was used last in this project."}
            </div>
          )}
        </div>
      );
  } else if (link.state === "stopped")
    body = (
      <div className="sim-card">
        <b>{claim.name} stopped</b>
        The simulator shut down or stopped responding. This session still holds it.
        <div className="sim-acts col">
          <button className="btn primary" onClick={() => connect(mine ?? { udid: claim.udid, name: claim.name, runtime: claim.runtime ?? "", state: "shutdown" })}>
            Restart {claim.name}
          </button>
          <button className="btn" onClick={() => setPicker(true)}>
            Choose another device
          </button>
        </div>
      </div>
    );
  else if (link.state === "error")
    body = (
      <div className="sim-empty">
        <b>{claim.name} could not be reached</b>
        {link.message}
        <div className="sim-acts">
          <button className="btn" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </div>
      </div>
    );
  else
    body = (
      <>
        {link.state === "connecting" && <div className="sim-note over">Connecting to {claim.name}…</div>}
        <div className="sim-screen" style={{ width: shown.w || undefined, height: shown.h || undefined, visibility: link.state === "live" && shown.w > 0 ? "visible" : "hidden" }}>
          <canvas ref={canvas} data-testid="sim-canvas" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} onWheel={onWheel} onContextMenu={(e) => e.preventDefault()} />
          <textarea ref={keys} className="sim-keys" aria-label={`Type on ${claim.name}`} autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} rows={1} onKeyDown={onKeyDown} onKeyUp={onKeyUp} onInput={onInput} onCompositionEnd={flushText} />
        </div>
      </>
    );

  return (
    <aside className={clsx("sim", embedded && "embedded")} aria-label="iOS Simulator" style={embedded ? undefined : { width: dragW ?? width ?? PANEL_DEFAULT }}>
      {!embedded && <div className="sim-resize" onPointerDown={startResize} role="separator" aria-orientation="vertical" aria-label="Resize the simulator panel" />}
      <div className="sim-bar">
        <div className="pop-wrap" ref={pickerEl}>
          <button className={clsx("sim-device", picker && "on")} onClick={() => setPicker(!picker)} disabled={!available} aria-haspopup="menu" aria-expanded={picker} aria-label="Choose a device">
            {title ? (
              <>
                <b>{title}</b>
                {runtime && <span>{runtime}</span>}
                {claim && !starting && link.state === "stopped" && <span>· stopped</span>}
              </>
            ) : (
              <span>No device</span>
            )}
            <ChevronDown size={13} strokeWidth={1.75} />
          </button>
          {picker && (
            <div className="menu sim-menu" role="menu" aria-label="Devices">
              {devicesQ.error && <div className="menu-label">{devicesQ.error}</div>}
              {running.length > 0 && <div className="menu-label">Running</div>}
              {running.map(row)}
              {running.length > 0 && stoppedDevices.length > 0 && <div className="menu-sep" />}
              {stoppedDevices.length > 0 && <div className="menu-label">Available · starts when selected</div>}
              {stoppedDevices.map(row)}
              {devices.length === 0 && !devicesQ.error && <div className="menu-label">{devicesQ.loading ? "Looking for simulators…" : "No iOS simulator found"}</div>}
              {claim && (
                <>
                  <div className="menu-sep" />
                  <button className="menu-item" role="menuitem" onClick={disconnect}>
                    Disconnect
                  </button>
                  <button className="menu-item" role="menuitem" onClick={shutdown}>
                    Shut down {claim.name}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
        <span className="spacer" />
        <button className="icon-btn" onClick={toggleAppearance} disabled={!live || !appearance} title={appearance ? `Appearance: ${appearance === "dark" ? "Dark" : "Light"} — click to switch` : "Appearance"} aria-label="Switch light or dark appearance">
          {appearance === "dark" ? <Moon size={15} strokeWidth={1.75} /> : <Sun size={15} strokeWidth={1.75} />}
        </button>
        <span className="sim-sep" />
        <button className="icon-btn" onClick={() => setZoom((z) => zoomStep(z, -1))} disabled={!live} title="Zoom out" aria-label="Zoom out">
          <ZoomOut size={15} strokeWidth={1.75} />
        </button>
        <button className={clsx("icon-btn", live && zoom === 1 && "on")} onClick={() => setZoom(1)} disabled={!live} title="Fit to panel" aria-label="Fit to panel" aria-pressed={zoom === 1}>
          <Maximize size={15} strokeWidth={1.75} />
        </button>
        <button className="icon-btn" onClick={() => setZoom((z) => zoomStep(z, 1))} disabled={!live} title="Zoom in" aria-label="Zoom in">
          <ZoomIn size={15} strokeWidth={1.75} />
        </button>
      </div>

      <div className={clsx("sim-stage", zoom > 1 && "scroll")} ref={stageEl}>
        {live && agentActive && (
          <span className="sim-agent" role="status">
            <span className="sim-dot" />
            Claude is using the simulator
          </span>
        )}
        {body}
      </div>

      <div className="sim-foot">
        <button className="icon-btn" onClick={() => send({ t: "button", name: "home" })} disabled={!live} title="Home" aria-label="Home">
          <House size={15} strokeWidth={1.75} />
        </button>
        <button className="icon-btn" onClick={screenshot} disabled={!live} title="Screenshot to chat" aria-label="Screenshot to chat">
          <Camera size={15} strokeWidth={1.75} />
        </button>
      </div>
    </aside>
  );
}
