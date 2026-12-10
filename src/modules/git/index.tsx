import { GitBranch } from "lucide-react";
import { useCapability } from "../host";
import type { BuliModule, ScreenProps } from "../types";
import { GitTree } from "./GitTree";
import "./styles.css";

function Screen({ ctx, space, request }: ScreenProps) {
  const openEditor = useCapability("editor.open");
  const r = request?.value as { checkout?: string; sha?: string } | undefined;
  const focus = request && r?.checkout ? { checkout: r.checkout, sha: r.sha, n: request.n } : undefined;
  return <GitTree family={space} focus={focus} onOpenSession={ctx.openSession} onOpenIde={openEditor && ((checkout) => openEditor({ checkout }))} onClose={ctx.close} />;
}

export const git: BuliModule = {
  id: "git",
  name: "Git Tree",
  description: "The commit graph, branches and worktrees of a space. Stage, commit and clean up from one screen.",
  offNote: "Sessions still commit, push and open pull requests.",
  icon: GitBranch,
  Screen,
  nav: { label: "Git Tree", slot: "tools", hint: "⌘G", toggle: true },
  commands: [{ id: "git", label: "Open Git Tree", hint: "⌘G", icon: GitBranch, run: (ctx) => ctx.open("git") }],
  shortcuts: [{ key: "g", run: (ctx) => (ctx.mode === "git" ? ctx.close() : ctx.open("git")) }],
  provides: { "changes.review": (ctx, p) => ctx.open("git", { request: p }) },
};
