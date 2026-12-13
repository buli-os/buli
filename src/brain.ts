/**
 * The project brain, seen from the interface: the shapes the daemon returns, and a way for the
 * chip at the end of a conversation to open the brain in Settings at the right file.
 */
import type { DiffLine } from "./types";

export type BrainMode = "auto" | "manual" | "off";

export interface BrainConfig {
  mode: BrainMode;
  delayMin: number;
}

export interface BrainFile {
  path: string;
  content: string;
}

export interface BrainUpdate {
  id: string;
  projectId: string;
  sessionId: string | null;
  sessionTitle?: string | null;
  /** session: after a conversation · complete: added from a chip · user: edited by hand · cleanup. */
  source: "session" | "complete" | "user" | "cleanup";
  commitSha: string;
  summary: string;
  files: { path: string; add: number; del: number }[];
  status: "applied" | "reverted" | "amended";
  costUsd?: number | null;
  createdAt: number;
}

export interface BrainDiff {
  update: BrainUpdate;
  files: { path: string; lines: DiffLine[] }[];
}

export const brainModes: { id: BrainMode; name: string; long: string }[] = [
  { id: "auto", name: "Automatic", long: "After a conversation has been quiet for a few minutes, or when it is closed or archived, Claude decides whether anything is worth keeping." },
  { id: "manual", name: "On request", long: "Sessions read the brain; it changes only when you type /brain in a session, or edit it here." },
  { id: "off", name: "Off", long: "Sessions do not read the brain and nothing is added. Its files are kept." },
];

/** What Settings should show when it opens on the brain. */
export interface BrainTarget {
  projectId: string;
  path?: string;
  /** The change being edited: saving marks it amended. */
  updateId?: string;
}

let pending: BrainTarget | null = null;
const EVENT = "buli:open-brain";

export function openBrain(t: BrainTarget) {
  pending = t;
  window.dispatchEvent(new CustomEvent(EVENT));
}

/** Read once by the brain pane. */
export function takeBrainTarget(): BrainTarget | null {
  const t = pending;
  pending = null;
  return t;
}

export function onOpenBrain(fn: () => void): () => void {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
}

export const INTERVIEW_MESSAGE =
  "Interview me to fill this project's brain. Ask one question at a time and wait for my answer: what the project is and who it is for, " +
  "where it stands and what comes next, how I like to work with you, the decisions already taken and why. " +
  "When we are done, sum up what you learned in a short list.";
