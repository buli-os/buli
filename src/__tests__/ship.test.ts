import { describe, expect, it } from "vitest";
import { commitMessage, shipSteps } from "../ship";
import type { PrStatus, ShipStatus } from "../types";

const st = (over: Partial<ShipStatus> = {}): ShipStatus => ({
  workspace: "worktree",
  branch: "john/x",
  base: "main",
  dirty: 0,
  ahead: 0,
  hasRemote: true,
  upstream: false,
  unpushed: 0,
  pr: null,
  gh: true,
  mergedAt: null,
  worktreeRemoved: false,
  mainCheckout: null,
  ...over,
});
const pr = (over: Partial<PrStatus> = {}): PrStatus => ({ number: 42, state: "OPEN", url: "https://x/pr/42", title: "x", draft: false, mergeable: "MERGEABLE", checks: [{ name: "ci", status: "pass", url: null }], ...over });
const keys = (s: ShipStatus) => shipSteps(s).steps.map((x) => x.key);
const primary = (s: ShipStatus) => shipSteps(s).steps.find((x) => x.primary)?.key;
const step = (s: ShipStatus, k: string) => shipSteps(s).steps.find((x) => x.key === k)!;

describe("ship steps", () => {
  it("uncommitted work: Commit first, Create PR waits for it", () => {
    const s = st({ dirty: 3 });
    expect(keys(s)).toEqual(["commit", "pr", "merge", "cleanup"]);
    expect(primary(s)).toBe("commit");
    expect(step(s, "commit").detail).toBe("3 uncommitted files");
    expect(step(s, "pr").enabled).toBe(false);
    expect(step(s, "pr").reason).toBe("Commit first");
  });

  it("committed, no PR yet: Create PR is next", () => {
    const s = st({ ahead: 2 });
    expect(primary(s)).toBe("pr");
    expect(step(s, "merge").enabled).toBe(false);
  });

  it("PR open with passing checks: Merge is next and asks to confirm; unpushed commits come first", () => {
    expect(primary(st({ ahead: 2, upstream: true, pr: pr() }))).toBe("merge");
    expect(step(st({ ahead: 2, upstream: true, pr: pr() }), "merge").confirm).toBe(true);
    const s = st({ ahead: 3, upstream: true, unpushed: 1, pr: pr() });
    expect(keys(s)).toEqual(["commit", "push", "pr", "merge", "cleanup"]);
    expect(primary(s)).toBe("push");
    expect(step(s, "push").detail).toBe("1 commit not on origin — updates PR #42");
    expect(step(s, "merge").reason).toBe("Push first");
  });

  it("failing checks or conflicts block the merge with the reason", () => {
    const failing = st({ ahead: 1, upstream: true, pr: pr({ checks: [{ name: "e2e", status: "fail", url: null }] }) });
    expect(step(failing, "merge").enabled).toBe(false);
    expect(step(failing, "merge").detail).toMatch(/failing check/);
    expect(step(failing, "pr").detail).toBe("#42 · 1 check failing");
    expect(step(st({ ahead: 1, upstream: true, pr: pr({ mergeable: "CONFLICTING" }) }), "merge").reason).toMatch(/Conflicts with main/);
  });

  it("merged: Clean up becomes the primary action", () => {
    const s = st({ ahead: 1, upstream: true, pr: pr({ state: "MERGED" }) });
    expect(step(s, "merge").state).toBe("done");
    expect(primary(s)).toBe("cleanup");
    expect(primary(st({ ahead: 1 }))).not.toBe("cleanup");
  });

  it("no remote: merge locally, with the main checkout's preconditions", () => {
    const s = st({ hasRemote: false, gh: false, ahead: 2, mainCheckout: { branch: "main", clean: true } });
    expect(keys(s)).toEqual(["commit", "mergeLocal", "cleanup"]);
    expect(primary(s)).toBe("mergeLocal");
    expect(step(s, "commit").detail).toBe("Nothing to commit · 2 commits on this branch");
    const away = st({ hasRemote: false, ahead: 2, mainCheckout: { branch: "feature/x", clean: true } });
    expect(step(away, "mergeLocal").enabled).toBe(false);
    expect(step(away, "mergeLocal").warn).toBe("Your main checkout is on feature/x. Switch it to main to merge here.");
    expect(step(st({ hasRemote: false, ahead: 2, mainCheckout: { branch: "main", clean: false } }), "mergeLocal").warn).toMatch(/uncommitted/);
    expect(primary(st({ hasRemote: false, ahead: 2, mergedAt: 1 }))).toBe("cleanup");
  });

  it("missing GitHub CLI is explained", () => {
    const s = st({ ahead: 1, gh: false });
    expect(step(s, "pr").state).toBe("na");
    expect(step(s, "pr").detail).toMatch(/GitHub CLI/);
  });

  it("current-branch sessions only commit and push", () => {
    const s = st({ workspace: "local", base: null, dirty: 2, upstream: true, unpushed: 0 });
    expect(keys(s)).toEqual(["commit", "push"]);
    expect(shipSteps(s).note).toMatch(/only available for worktree sessions/);
    expect(primary(st({ workspace: "local", upstream: true, unpushed: 2 }))).toBe("push");
  });

  it("removed worktree shows nothing to do", () => {
    expect(shipSteps(st({ worktreeRemoved: true })).steps).toEqual([]);
  });

  it("commit message: title, then the summary outcome", () => {
    expect(commitMessage("Email link", "Todos keep a link.")).toBe("Email link\n\nTodos keep a link.");
    expect(commitMessage("  ", null)).toBe("Update");
  });
});
