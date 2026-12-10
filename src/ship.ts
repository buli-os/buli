// What the "Ship this branch" card shows: one row per step, and which one comes next.
// Pure, so the rules are tested without a daemon.
import type { ShipStatus } from "./types";

export type ShipAction = "commit" | "push" | "pr" | "merge" | "mergeLocal" | "cleanup";

export interface ShipStep {
  key: ShipAction;
  label: string;
  detail: string;
  /** done: nothing left to do · todo: can or will be done · na: not possible here. */
  state: "done" | "todo" | "na";
  /** Button label; no button when absent. */
  action?: string;
  enabled: boolean;
  /** Why the button is disabled (tooltip). */
  reason?: string;
  /** A blocking precondition worth showing under the row. */
  warn?: string;
  /** Needs a second click to confirm. */
  confirm?: boolean;
  primary?: boolean;
  link?: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function shipSteps(st: ShipStatus): { steps: ShipStep[]; note?: string } {
  if (!st.workspace || st.worktreeRemoved) return { steps: [] };
  const base = st.base ?? "main";
  const steps: ShipStep[] = [];
  const merged = !!st.mergedAt || st.pr?.state === "MERGED";

  steps.push(
    st.dirty > 0
      ? { key: "commit", label: "Commit", detail: `${plural(st.dirty, "uncommitted file")}`, state: "todo", action: "Commit…", enabled: true }
      : { key: "commit", label: "Commit", detail: st.ahead > 0 && !st.hasRemote ? `Nothing to commit · ${plural(st.ahead, "commit")} on this branch` : "Nothing to commit", state: "done", enabled: false },
  );

  if (st.workspace === "local") {
    if (st.hasRemote) {
      if (st.upstream && st.unpushed === 0) steps.push({ key: "push", label: "Push", detail: "Up to date with origin", state: "done", action: "Push", enabled: false });
      else steps.push({ key: "push", label: "Push", detail: st.upstream ? `${plural(st.unpushed, "commit")} not on origin` : "Not on origin yet", state: "todo", action: "Push", enabled: st.dirty === 0, reason: st.dirty > 0 ? "Commit first" : undefined });
    }
    return mark(steps, "Pull requests and clean up are only available for worktree sessions.");
  }

  if (st.hasRemote) {
    const pr = st.pr;
    if (st.upstream && st.unpushed > 0 && !merged) {
      steps.push({ key: "push", label: "Push", detail: `${plural(st.unpushed, "commit")} not on origin${pr ? ` — updates PR #${pr.number}` : ""}`, state: "todo", action: "Push", enabled: true });
    }
    if (pr) {
      const checks = pr.checks ?? [];
      const failing = checks.filter((c) => c.status === "fail").length;
      const running = checks.some((c) => c.status === "running");
      const passing = checks.filter((c) => c.status === "pass").length;
      const detail = !checks.length ? "" : failing ? ` · ${failing} check${failing === 1 ? "" : "s"} failing` : running ? " · checks running" : ` · ${passing}/${checks.length} checks passing`;
      steps.push({ key: "pr", label: "Pull request", detail: `#${pr.number}${detail}`, state: "done", enabled: false, link: pr.url });
    } else if (!st.gh) {
      steps.push({ key: "pr", label: "Pull request", detail: "Install and sign in to the GitHub CLI (gh) to open pull requests.", state: "na", action: "Create PR", enabled: false });
    } else {
      const reason = st.dirty > 0 ? "Commit first" : st.ahead === 0 ? "Nothing to open a pull request for yet" : undefined;
      steps.push({ key: "pr", label: "Pull request", detail: "Pushes the branch and opens a PR with summary.md as its body", state: "todo", action: "Create PR", enabled: !reason, reason });
    }

    if (merged) {
      steps.push({ key: "merge", label: "Merge", detail: `Merged into ${base}`, state: "done", enabled: false });
    } else if (!pr) {
      steps.push({ key: "merge", label: "Merge", detail: st.gh ? `Squash into ${base} once checks pass` : "Needs a pull request", state: st.gh ? "todo" : "na", action: "Merge", enabled: false, reason: "Open a pull request first" });
    } else if (pr.state === "CLOSED") {
      steps.push({ key: "merge", label: "Merge", detail: `PR #${pr.number} was closed without merging`, state: "na", enabled: false });
    } else {
      const checks = pr.checks ?? [];
      const reason = checks.some((c) => c.status === "fail")
        ? "Fix the failing check first — open a follow-up to ask Claude"
        : checks.some((c) => c.status === "running")
          ? "Waiting for checks to finish"
          : pr.mergeable === "CONFLICTING"
            ? `Conflicts with ${base} — ask Claude to rebase in a follow-up`
            : st.unpushed > 0
              ? "Push first"
              : st.dirty > 0
                ? "Commit and push first"
                : undefined;
      steps.push({ key: "merge", label: "Merge", detail: reason ?? `Squash into ${base}`, state: "todo", action: "Merge", enabled: !reason, reason, confirm: true });
    }
  } else if (merged) {
    steps.push({ key: "mergeLocal", label: `Merge into ${base}`, detail: `Merged into ${base}`, state: "done", enabled: false });
  } else {
    const mc = st.mainCheckout;
    const warn = mc && mc.branch && mc.branch !== base ? `Your main checkout is on ${mc.branch}. Switch it to ${base} to merge here.` : mc && !mc.clean ? "Your main checkout has uncommitted changes." : undefined;
    const reason = st.dirty > 0 ? "Commit first" : st.ahead === 0 ? "Nothing to merge yet" : warn;
    steps.push({ key: "mergeLocal", label: `Merge into ${base}`, detail: `Squash into ${base} in your main checkout`, state: "todo", action: "Merge locally", enabled: !reason, reason, warn: st.dirty === 0 && st.ahead > 0 ? warn : undefined, confirm: true });
  }

  steps.push(
    merged
      ? { key: "cleanup", label: "Clean up", detail: "Remove the worktree and the local branch, close the session", state: "todo", action: "Clean up", enabled: true, confirm: true }
      : { key: "cleanup", label: "Clean up", detail: "Branch not merged yet — the worktree is removed, the branch is kept", state: "todo", action: "Clean up", enabled: true, confirm: true },
  );
  return mark(steps);
}

/** The first actionable step gets the primary button; Clean up only once the branch is merged. */
function mark(steps: ShipStep[], note?: string) {
  const merged = steps.some((s) => (s.key === "merge" || s.key === "mergeLocal") && s.state === "done");
  const next = steps.find((s) => s.state === "todo" && s.enabled && (s.key !== "cleanup" || merged));
  if (next) next.primary = true;
  return { steps, note };
}

/** First line of the proposed commit message, with the summary's outcome as the body. */
export function commitMessage(title: string, outcome?: string | null) {
  const head = title.trim() || "Update";
  return outcome?.trim() ? `${head}\n\n${outcome.trim()}` : head;
}
