/** Something the IDE can show: the main checkout, a session's worktree, or a branch read from git. */
export interface Checkout {
  id: string;
  kind: "main" | "worktree" | "branch";
  branch: string;
  path: string;
  abs?: string;
  session?: string;
  hasChanges?: boolean;
}
