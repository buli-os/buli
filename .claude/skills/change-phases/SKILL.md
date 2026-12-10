---
name: change-phases
description: Change the phases of a Development session (Plan, Design, Build, Review, Summary), such as their instructions, names, order, gates or number. Use when the user wants another process from idea to shipped.
argument-hint: "[the process you want]"
---

# Change the phases

The process wanted: $ARGUMENTS

Choose the smallest change that gives it:

| They want | Change |
|---|---|
| Claude to act differently in a phase | `instructions` in `crates/buli-daemon/src/phases.rs` |
| Another name or description on screen | `phases` in `src/types.ts` (`label`, `goal`, `gate`). Keep the `id` |
| No phases for some sessions | Nothing: a fast-track session already has none |
| A phase less, a phase more, or another order | All of the list below |

## Changing the list itself

Phase ids are written in many files. Find them all first:

```bash
grep -rnE '"(plan|design|build|review|summary)"' crates/buli-daemon/src src e2e
```

Some are other things with the same name: `plan` is also a document kind and a permission mode.

1. `phases.rs`: `PHASES`, `artifact_file`, `instructions`, `write_block_reason` (no edits before
   Build) and the list of phases in `system_prompt`.
2. `mcp.rs`: the phases allowed in `request_gate`, and the tools a phase uses.
3. `attention.rs`, `domain.rs`, `ship.rs`, `threads.rs`: what is waiting for the user, and what
   Summary opens.
4. `src/types.ts`: the `Phase` type and `phases`. Then let `pnpm typecheck` lead you to `Session.tsx`
   and the rest.
5. `crates/buli-daemon/tests/fake-claude.mjs`: the scripted agent does the work of each phase.
6. The tests: `crates/buli-daemon/tests/flow.rs` and `e2e/03-phases.spec.ts` first.

Sessions already in a removed phase keep its id in the database. Move them to another phase in a
migration, and say so to the user.

A gate is approved by a person. Do not let the agent approve its own unless the user asks for
exactly that.
