/**
 * The contract of a module: an optional part of Buli, turned on and off in Settings → Modules.
 *
 * A module lives in its own folder and declares what it adds — a screen, a sidebar entry, commands,
 * shortcuts — in a manifest. The app only goes through the registry: it never names a module, and
 * a module never imports another one. What they need from each other goes through capabilities.
 */
import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";
import type { SettingsTab } from "../components/Settings";
import type { Family, Project, Session, Snapshot } from "../types";

/** What the app can ask of whichever module provides it; absent when none does. */
export interface Capabilities {
  /** Show a checkout in a code editor: `main` or a session id, at a file and line if given. */
  "editor.open": { checkout: string; path?: string; line?: number };
  /** Show a checkout's local changes, to review, stage and commit them: `main` or a session id. */
  "changes.review": { checkout: string; /** Show this commit in the log instead of the local changes. */ sha?: string };
}

export interface StartSession {
  title?: string;
  firstMessage?: string;
  /** Sent along with the session's creation; the daemon side of the module reads them. */
  params?: Record<string, unknown>;
  /** Let the user edit the first message before it is sent. */
  editMessage?: boolean;
}

export interface OpenOptions {
  /** What the screen should show on arriving (a file, say). */
  request?: unknown;
  /** Another space than the current one. */
  spaceId?: string;
  /** Merged into the module's remembered state for that space. */
  state?: Record<string, unknown>;
}

/** The app, as a module sees it. */
export interface ModuleCtx {
  snap: Snapshot;
  project: Project;
  space: Family | undefined;
  /** The screen shown: a module id, or one of the app's own. */
  mode: string;
  /** Show a module's screen. */
  open: (moduleId: string, o?: OpenOptions) => void;
  /** Leave a module's screen: back to the session behind it, or to the overview. */
  close: () => void;
  openSession: (id: string) => void;
  /** Open the New session dialog, prefilled. */
  startSession: (s: StartSession) => void;
  openSettings: (tab: SettingsTab) => void;
}

export interface ScreenProps {
  ctx: ModuleCtx;
  project: Project;
  space: Family;
  /** Remembered per space across launches. */
  state: Record<string, unknown>;
  setState: (patch: Record<string, unknown>) => void;
  /** The last `open` request; `n` changes with each one. */
  request?: { n: number; value: unknown };
}

export interface ModuleNav {
  label: string;
  /** In the rail — `top`: with the space's lists, after Overview; `tools`: after Search. `list`: a row of the sidebar's list, under New session. */
  slot: "top" | "tools" | "list";
  /** Shortcut shown on the right. */
  hint?: string;
  /** Clicking it again leaves the screen. */
  toggle?: boolean;
  /** A count shown on the right when above zero (in the list, instead of the shortcut). */
  badge?: (snap: Snapshot, space: Family) => number;
}

export interface ModuleCommand {
  id: string;
  label: string;
  hint?: string;
  icon: LucideIcon;
  run: (ctx: ModuleCtx) => void;
}

export interface ModuleShortcut {
  /** With ⌘: the key, lower case. */
  key: string;
  shift?: boolean;
  /** Return false to leave the key to whoever else handles it. */
  run: (ctx: ModuleCtx) => void | false;
}

export interface BuliModule {
  /** Stable identifier, shared with the daemon side. Also the app's mode while its screen shows. */
  id: string;
  name: string;
  description: string;
  /** Settings, while it is off: what keeps working without it. */
  offNote?: string;
  icon: LucideIcon;
  /** Where it applies — `dev` (the default): Development spaces only. `all`: every space, for what belongs to the project. */
  spaces?: "dev" | "all";
  Screen: ComponentType<ScreenProps>;
  nav: ModuleNav;
  commands?: ModuleCommand[];
  shortcuts?: ModuleShortcut[];
  provides?: { [K in keyof Capabilities]?: (ctx: ModuleCtx, payload: Capabilities[K]) => void };
  /** Rows added to a session's details. `onLeave` is called before navigating away. */
  SessionDetails?: ComponentType<{ session: Session; ctx: ModuleCtx; onLeave?: () => void }>;
}
