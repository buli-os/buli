export interface GitBranch {
  name: string;
  sha: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  gone: boolean;
  worktree: string | null;
  current: boolean;
  at: number;
}

export interface GitWorktree {
  path: string;
  name: string;
  rel: string;
  branch?: string;
  sha?: string;
  detached?: boolean;
  main: boolean;
  current: boolean;
  sessionId: string | null;
  sessionTitle: string | null;
  /** A session owns this worktree (deleting it closes the session). */
  owned: boolean;
  running: boolean;
}

export interface GitOpState {
  op: "merge" | "rebase" | "cherry-pick" | "revert";
  step?: number | null;
  total?: number | null;
  branch?: string;
  message?: string;
  sha?: string;
  conflicted: number;
}

export interface GitRefs {
  repo: string;
  dir: string;
  head: { branch: string | null; sha: string | null };
  branches: GitBranch[];
  remotes: { name: string; sha: string; at: number }[];
  remoteNames: string[];
  tags: { name: string; sha: string; annotated: boolean; at: number }[];
  stashes: { ref: string; sha: string; message: string; at: number }[];
  worktrees: GitWorktree[];
  state: GitOpState | null;
}

export interface GitLogCommit {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  at: number;
  subject: string;
  refs: string[];
  hasBody: boolean;
  onHead: boolean;
}

export interface GitFile {
  path: string;
  kind: "A" | "M" | "D" | "R" | "?" | "U";
  from?: string | null;
}

export interface GitCommitDetail {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  at: number;
  committer: string;
  committedAt: number;
  refs: string[];
  message: string;
  files: GitFile[];
}

export interface GitStatus {
  staged: GitFile[];
  unstaged: GitFile[];
  conflicted: GitFile[];
}
