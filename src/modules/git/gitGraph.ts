/**
 * Lane layout for the Git Tree graph. Commits arrive newest first in topological order; each
 * gets a column ("lane") and the rails drawn around it in its row.
 *
 * `lanes[i]` holds the sha lane i is waiting for (`null` = free). For each commit:
 * - it takes the first lane waiting for it, else the first free lane;
 * - other lanes that were waiting for it converge into it and free up;
 * - its first parent inherits its lane; each further parent reuses the lane already waiting for
 *   it, else opens the first free one;
 * - free lanes at the right edge are dropped so the graph stays narrow.
 */

export interface GraphCommit {
  sha: string;
  parents: string[];
}

export interface GraphRow {
  /** Column of the commit's dot. */
  lane: number;
  /** Lanes that cross this row top to bottom without touching the commit. */
  through: number[];
  /** A rail comes into the dot from above. */
  fromAbove: boolean;
  /** A rail leaves the dot downwards (the first parent). */
  toBelow: boolean;
  /** Lanes that end in this commit, curving in from above. */
  mergesIn: number[];
  /** Lanes opened by further parents, curving out below. */
  forksOut: number[];
  /** More than one parent. */
  merge: boolean;
  /** Number of columns this row needs. */
  width: number;
}

export type Lanes = (string | null)[];

export function layout(commits: GraphCommit[], start: Lanes = []): { rows: GraphRow[]; lanes: Lanes } {
  const lanes: Lanes = [...start];
  const rows: GraphRow[] = [];
  for (const c of commits) {
    const waiting: number[] = [];
    lanes.forEach((s, i) => s === c.sha && waiting.push(i));
    let lane = waiting.length ? waiting[0] : lanes.indexOf(null);
    if (lane < 0) {
      lane = lanes.length;
      lanes.push(null);
    }
    const before = [...lanes];
    const mergesIn = waiting.slice(1);
    for (const i of mergesIn) lanes[i] = null;
    lanes[lane] = c.parents[0] ?? null;
    const forksOut: number[] = [];
    for (const p of c.parents.slice(1)) {
      const at = lanes.indexOf(p);
      if (at >= 0) {
        forksOut.push(at);
        continue;
      }
      let free = lanes.indexOf(null);
      if (free < 0) {
        free = lanes.length;
        lanes.push(null);
      }
      lanes[free] = p;
      forksOut.push(free);
    }
    const width = Math.max(before.length, lanes.length, lane + 1);
    const through: number[] = [];
    for (let i = 0; i < before.length; i++) if (before[i] !== null && i !== lane && !mergesIn.includes(i)) through.push(i);
    rows.push({ lane, through, fromAbove: waiting.length > 0, toBelow: lanes[lane] !== null, mergesIn, forksOut, merge: c.parents.length > 1, width });
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
  }
  return { rows, lanes };
}

/** Muted lane colours; lane 0 (the first line of history) gets the first. */
export const LANE_COLORS = ["#e8a317", "#8a6d3b", "#d9452b", "#3d7be0", "#2e9e5b", "#9b59b6"];
export const laneColor = (i: number) => LANE_COLORS[i % LANE_COLORS.length];

/** `feat(scope):` part of a Conventional Commits subject, shown in bold. */
export function splitType(subject: string): [string, string] {
  const m = /^([a-z]+(?:\([^)]*\))?!?:)(.*)$/.exec(subject);
  return m ? [m[1], m[2]] : ["", subject];
}

export type RefKind = "head" | "local" | "worktree" | "remote" | "tag" | "detached";
export interface RefBadge {
  name: string;
  kind: RefKind;
}

/**
 * `%D` decorations → badges. `current` is the working copy's branch (gets the check mark),
 * `withWorktree` the local branches checked out in some worktree, `remotes` the remote names.
 */
export function refBadges(decorations: string[], current: string | null, withWorktree: Set<string>, remotes: string[]): RefBadge[] {
  const out: RefBadge[] = [];
  for (const d of decorations) {
    const name = d.startsWith("HEAD -> ") ? d.slice(8) : d;
    if (d === "HEAD") {
      if (!current) out.push({ name: "HEAD", kind: "detached" });
    } else if (name.startsWith("tag: ")) out.push({ name: name.slice(5), kind: "tag" });
    else if (remotes.some((r) => name.startsWith(`${r}/`))) {
      if (!name.endsWith("/HEAD")) out.push({ name, kind: "remote" });
    } else if (name === current) out.push({ name, kind: "head" });
    else out.push({ name, kind: withWorktree.has(name) ? "worktree" : "local" });
  }
  const order: Record<RefKind, number> = { head: 0, detached: 0, worktree: 1, local: 2, remote: 3, tag: 4 };
  return out.sort((a, b) => order[a.kind] - order[b.kind]);
}
