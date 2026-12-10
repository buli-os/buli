---
name: check
description: Run the checks that match what changed in Buli and report the result. Use before saying a change is done, before a commit, or when asked whether everything still works.
---

# Check the work

Start with `git status --short` and `git diff --stat`, then run what applies:

| Changed | Run |
|---|---|
| `src/` | `pnpm typecheck && pnpm test` |
| `crates/buli-daemon/` | `pnpm test:rust` |
| `src-tauri/` | `cargo check -p buli`, then look at it with `pnpm app` |
| What a user sees, or an RPC method | also `cargo build -p buli-daemon && pnpm test:e2e` (about four minutes, needs Google Chrome) |
| Only documentation | Nothing. Check the links |

- Run the whole end-to-end suite: the specs depend on each other.
- On a failure, read the error and find out whether your change caused it. If it seems unrelated,
  prove it on a clean checkout before saying so.
- Report what ran, what passed, and what you did not run.
