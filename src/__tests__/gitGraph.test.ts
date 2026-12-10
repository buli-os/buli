import { describe, expect, it } from "vitest";
import { layout, refBadges, splitType, type GraphCommit } from "../modules/git/gitGraph";

const c = (sha: string, ...parents: string[]): GraphCommit => ({ sha, parents });

describe("graph layout", () => {
  it("keeps a linear history in one lane", () => {
    const { rows, lanes } = layout([c("c", "b"), c("b", "a"), c("a")]);
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0]);
    expect(rows.map((r) => [r.fromAbove, r.toBelow])).toEqual([
      [false, true],
      [true, true],
      [true, false],
    ]);
    expect(rows.every((r) => r.width === 1 && r.through.length === 0)).toBe(true);
    expect(lanes).toEqual([]);
  });

  it("opens a lane for a branch and closes it at the fork point", () => {
    // main: m2 - m1 - base ; topic: t1 - base
    const { rows } = layout([c("m2", "m1"), c("t1", "base"), c("m1", "base"), c("base")]);
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0, 0]);
    expect(rows[1]).toMatchObject({ fromAbove: false, toBelow: true, through: [0] });
    expect(rows[2]).toMatchObject({ through: [1] });
    // At the fork point the topic lane converges into main's.
    expect(rows[3]).toMatchObject({ lane: 0, mergesIn: [1], through: [] });
  });

  it("draws a merge: second parent forks out, then rejoins", () => {
    // M merges t into m: M(m, t) ; t(base) ; m(base) ; base
    const { rows } = layout([c("M", "m", "t"), c("t", "base"), c("m", "base"), c("base")]);
    expect(rows[0]).toMatchObject({ lane: 0, merge: true, forksOut: [1], width: 2 });
    expect(rows[1]).toMatchObject({ lane: 1, fromAbove: true, through: [0] });
    expect(rows[2]).toMatchObject({ lane: 0, through: [1] });
    expect(rows[3]).toMatchObject({ lane: 0, mergesIn: [1] });
  });

  it("reuses the lane already waiting for a second parent", () => {
    // Two merges of the same commit p.
    const { rows } = layout([c("A", "x", "p"), c("B", "y", "p"), c("x", "r"), c("y", "r"), c("p", "r"), c("r")]);
    expect(rows[0].forksOut).toEqual([1]);
    expect(rows[1]).toMatchObject({ lane: 2, forksOut: [1] });
    expect(rows[4]).toMatchObject({ lane: 1 });
  });

  it("lays out an octopus merge", () => {
    const { rows } = layout([c("O", "a", "b", "d"), c("a", "r"), c("b", "r"), c("d", "r"), c("r")]);
    expect(rows[0]).toMatchObject({ merge: true, forksOut: [1, 2], width: 3 });
    expect(rows[4]).toMatchObject({ lane: 0, mergesIn: [1, 2] });
  });

  it("keeps parallel branches apart and reuses freed lanes", () => {
    const { rows } = layout([c("a2", "a1"), c("b2", "b1"), c("c1", "r"), c("a1", "r"), c("b1", "r"), c("r"), c("n2", "n1"), c("n1")]);
    expect(rows.slice(0, 5).map((r) => r.lane)).toEqual([0, 1, 2, 0, 1]);
    expect(rows[5]).toMatchObject({ lane: 0, mergesIn: [1, 2] });
    // A separate root after everything converged starts again at lane 0.
    expect(rows[6]).toMatchObject({ lane: 0, fromAbove: false });
  });

  it("gives the same result page by page", () => {
    const commits = [c("M", "m", "t"), c("t", "base"), c("m", "base"), c("base", "root"), c("x", "root"), c("root")];
    const whole = layout(commits).rows;
    const first = layout(commits.slice(0, 3));
    const second = layout(commits.slice(3), first.lanes);
    expect([...first.rows, ...second.rows]).toEqual(whole);
  });
});

describe("commit rows", () => {
  it("splits the Conventional Commits type", () => {
    expect(splitType("feat(git): add log")).toEqual(["feat(git):", " add log"]);
    expect(splitType("fix!: drop it")).toEqual(["fix!:", " drop it"]);
    expect(splitType("Merge branch 'x'")).toEqual(["", "Merge branch 'x'"]);
  });

  it("turns decorations into badges", () => {
    const b = refBadges(["HEAD -> john/a", "origin/john/a", "main", "tag: v1", "origin/HEAD", "john/b"], "john/a", new Set(["john/b"]), ["origin"]);
    expect(b).toEqual([
      { name: "john/a", kind: "head" },
      { name: "john/b", kind: "worktree" },
      { name: "main", kind: "local" },
      { name: "origin/john/a", kind: "remote" },
      { name: "v1", kind: "tag" },
    ]);
    // HEAD of another worktree is not this working copy's: it shows as a plain branch.
    expect(refBadges(["HEAD -> main"], "feat", new Set(), [])).toEqual([{ name: "main", kind: "local" }]);
  });
});
