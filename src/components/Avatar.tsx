import clsx from "clsx";
import { BookOpen, Briefcase, Code2, Folder, Globe, Lightbulb, Megaphone, Monitor, Palette, Rocket, Server, Smartphone, Users } from "lucide-react";
import type { FamilyIcon, Status } from "../types";

export const familyIcons: Record<FamilyIcon, typeof Folder> = {
  idea: Lightbulb,
  megaphone: Megaphone,
  mobile: Smartphone,
  desktop: Monitor,
  folder: Folder,
  code: Code2,
  server: Server,
  globe: Globe,
  book: BookOpen,
  users: Users,
  rocket: Rocket,
  briefcase: Briefcase,
  palette: Palette,
};

export function UserBadge({ name, size }: { name: string; size?: "sm" }) {
  return (
    <span className={clsx("avatar me", size)} title={name}>
      {(name.trim()[0] ?? "?").toUpperCase()}
    </span>
  );
}

export const statusLabel: Record<Status, string> = {
  running: "Agent running",
  review: "Waiting on you",
  idle: "Idle",
  done: "Done",
  error: "Failed",
};

/** Hand-drawn status glyphs: legible at 14px, no colored dots. */
export function StatusIcon({ status }: { status: Status }) {
  const c = 7;
  return (
    <span className={clsx("status", status)} title={statusLabel[status]} data-status={status}>
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
        {status === "idle" && <circle cx={c} cy={c} r="5.25" stroke="var(--fg-4)" strokeWidth="1.5" />}
        {status === "running" && (
          <>
            <circle cx={c} cy={c} r="5.25" stroke="var(--line-strong)" strokeWidth="1.5" />
            <path d="M7 1.75a5.25 5.25 0 0 1 5.25 5.25" stroke="var(--blue)" strokeWidth="1.5" strokeLinecap="round" />
          </>
        )}
        {status === "review" && (
          <>
            <circle cx={c} cy={c} r="5.25" stroke="var(--green)" strokeWidth="1.5" />
            <path d="M7 3.5a3.5 3.5 0 1 1-3.5 3.5H7Z" fill="var(--green)" />
          </>
        )}
        {status === "done" && (
          <>
            <circle cx={c} cy={c} r="6" fill="var(--fg-3)" />
            <path d="m4.6 7.1 1.6 1.6 3.2-3.3" stroke="var(--bg)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </>
        )}
        {status === "error" && (
          <>
            <circle cx={c} cy={c} r="6" fill="var(--red)" />
            <path d="M7 4.2v3.3M7 9.6v.1" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" />
          </>
        )}
      </svg>
    </span>
  );
}

/** Release progress ring. */
export function Ring({ value, total }: { value: number; total: number }) {
  const r = 5.5;
  const len = 2 * Math.PI * r;
  const pct = total ? value / total : 0;
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" style={{ transform: "rotate(-90deg)" }}>
      <circle cx="7" cy="7" r={r} fill="none" stroke="var(--line-strong)" strokeWidth="1.5" />
      <circle cx="7" cy="7" r={r} fill="none" stroke="var(--fg-2)" strokeWidth="1.5" strokeDasharray={`${len * pct} ${len}`} strokeLinecap="round" />
    </svg>
  );
}
