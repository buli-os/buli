/** Pure helpers of the iOS Simulator panel: geometry, zoom, and what a key press becomes. */

export interface SimDevice {
  udid: string;
  name: string;
  /** e.g. "iOS 27.2" */
  runtime: string;
  /** "booted", "shutdown", "booting"… */
  state: string;
  heldBy?: { sessionId: string; title: string } | null;
}

/** A device held by a session (from the snapshot). */
export interface SimClaim {
  udid: string;
  sessionId: string;
  sessionTitle: string;
  name: string;
  runtime: string | null;
  claimedAt: number;
}

export interface SimDevices {
  devices: SimDevice[];
  current: string | null;
  /** The device to offer: a running free one, else the one used last in the project. */
  suggested: string | null;
  /** A running device held by another session, when nothing free is running. */
  blocked: string | null;
}

export interface SimStatus {
  available: boolean;
  reason?: string;
  detail?: string | null;
}

export interface Size {
  w: number;
  h: number;
}

export const MIN_ZOOM = 0.4;
export const MAX_ZOOM = 3;
export const PANEL_MIN = 340;
export const PANEL_DEFAULT = 440;

/** Largest size with the device's proportions that fits the stage, never larger than the device's own pixels. */
export function fitSize(stage: Size, device: Size, pad = 28): Size {
  if (device.w <= 0 || device.h <= 0) return { w: 0, h: 0 };
  const room = { w: Math.max(40, stage.w - pad * 2), h: Math.max(40, stage.h - pad * 2) };
  const scale = Math.min(room.w / device.w, room.h / device.h, 1);
  return { w: Math.round(device.w * scale), h: Math.round(device.h * scale) };
}

/** One zoom step in (`+1`) or out (`-1`), in quarter steps within the allowed range. */
export function zoomStep(zoom: number, dir: 1 | -1): number {
  const next = Math.round((zoom + dir * 0.25) * 100) / 100;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
}

/** A pointer position as a fraction of the screen, 0…1 on both axes. */
export function toNormalized(clientX: number, clientY: number, rect: { left: number; top: number; width: number; height: number }): { x: number; y: number } {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
  return { x: clamp((clientX - rect.left) / rect.width), y: clamp((clientY - rect.top) / rect.height) };
}

/**
 * Width, in pixels, to ask the stream for: what the screen covers on this display, in steps of
 * 120 so that a resize does not send a request per pixel, and never more than the device has.
 */
export function streamWidth(cssWidth: number, dpr: number, deviceWidth: number): number {
  const wanted = Math.ceil((cssWidth * dpr) / 120) * 120;
  return Math.max(120, Math.min(deviceWidth > 0 ? deviceWidth : wanted, wanted));
}

/** Width of the panel after a drag, kept between its minimum and 60 % of the window. */
export function clampPanel(width: number, windowWidth: number): number {
  return Math.round(Math.min(Math.max(PANEL_MIN, windowWidth * 0.6), Math.max(PANEL_MIN, width)));
}

const SPECIAL: Record<string, number> = { Enter: 40, Escape: 41, Backspace: 42, Tab: 43, Delete: 76, ArrowRight: 79, ArrowLeft: 80, ArrowDown: 81, ArrowUp: 82 };

/**
 * The HID usage of a key the panel sends as a key (Enter, arrows…), or `null`. Text does not go
 * through here: it is read from a hidden field, so that accents typed with a dead key, an emoji
 * from the picker or a paste arrive whole. Shortcuts with ⌘ or ⌃ stay with Buli.
 */
export function specialKey(e: { key: string; metaKey?: boolean; ctrlKey?: boolean; isComposing?: boolean }): number | null {
  if (e.metaKey || e.ctrlKey || e.isComposing) return null;
  return e.key in SPECIAL ? SPECIAL[e.key] : null;
}

/** Where a wheel scroll has dragged the finger to, as a fraction of the screen. */
export function wheelPoint(start: { x: number; y: number }, dx: number, dy: number, rect: { width: number; height: number }): { x: number; y: number } {
  const clamp = (v: number) => Math.min(0.98, Math.max(0.02, v));
  if (rect.width <= 0 || rect.height <= 0) return start;
  return { x: clamp(start.x - dx / rect.width), y: clamp(start.y - dy / rect.height) };
}

/** Devices as the picker groups them. */
export function groupDevices(devices: SimDevice[]): { running: SimDevice[]; available: SimDevice[] } {
  return { running: devices.filter((d) => d.state !== "shutdown"), available: devices.filter((d) => d.state === "shutdown") };
}
