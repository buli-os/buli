# Buli, for coding agents

Buli is a **base**, not a finished product. Whoever opened this repository wants to turn it into
the IDE that fits the way *they* work, and you are the one doing the changes. Read this first.

## How to approach a change

1. **Change Buli itself.** There is no plugin store and no settings maze to go through. When the
   user wants something different, edit the code.
2. **Ask about the workflow, not the implementation.** "When a session is done, what do you do
   next?" tells you more than "which component should I edit?".
3. **Prefer removing to hiding.** A feature the user does not want can be deleted. Modules are
   made for that (see [docs/modules.md](docs/modules.md)).
4. **New, self-contained feature → a module.** Change of how sessions, spaces or the window
   work → the core.
5. **Keep the tests green, and change them when the behaviour is meant to change.** They are what
   lets the next customization be bold.

## The two halves

| | Where | What it owns |
|---|---|---|
| Daemon | `crates/buli-daemon` (Rust) | All state: SQLite, Claude processes, git, terminals, schedules |
| Window | `src` (React, TypeScript) | Rendering and input. Nothing durable lives here |
| Shell | `src-tauri` (Tauri) | Starts or finds the daemon, native menu, folder picker, dictation, in-app browser |

The window talks to the daemon over `POST /rpc` and gets events over `/ws`, on `127.0.0.1` with a
token. The daemon outlives the window: closing the app never stops a session.

A change usually goes **migration → daemon method → `src/types.ts` → UI → tests**.

## Where to look

| To change… | Start at |
|---|---|
| The phases of a session, their names, order, instructions | `crates/buli-daemon/src/phases.rs`, `phases` in `src/types.ts`, `src/components/Session.tsx` |
| What Claude is told about the app | `system_prompt` in `crates/buli-daemon/src/phases.rs` |
| The tools Claude can call to hand work back | `crates/buli-daemon/src/mcp.rs` |
| How Claude Code is started (flags, model, permissions) | `crates/buli-daemon/src/agent.rs` |
| Which agent CLIs are known | `crates/buli-daemon/src/agents_detect.rs`, `src/components/Settings.tsx` |
| An RPC method | `crates/buli-daemon/src/api.rs`, or a module's `methods` and `dispatch` |
| The database | `MIGRATIONS` in `crates/buli-daemon/src/store.rs` |
| The project brain (what Claude remembers between sessions) | `crates/buli-daemon/src/brain.rs`, `src/components/BrainPane.tsx`, `src/components/BrainChip.tsx` |
| Worktrees, branches, commits, shipping | `crates/buli-daemon/src/git.rs`, `ship.rs` |
| Routines | `crates/buli-daemon/src/sched.rs`, `src/automations.ts` |
| Colours, type, spacing | The tokens at the top of `src/styles.css` |
| The sidebar, the home screen | `src/components/Sidebar.tsx`, `src/components/Home.tsx` |
| Keyboard shortcuts | `src/App.tsx`, and each module's `shortcuts` |
| Starter projects | `starters` in `src/components/NewProject.tsx` |
| A feature with its own screen | `src/modules/<id>` and `crates/buli-daemon/src/modules/<id>` |

## Rules and skills

`.claude/` holds what Claude Code loads by itself. With another agent, read the matching file before
you start:

| | |
|---|---|
| `.claude/rules/` | The rules of one area, loaded when you open a file there: `daemon`, `database`, `ui`, `modules`, `shell`, `tests` |
| `.claude/skills/` | Step by step: `customize`, `new-module`, `remove-module`, `change-phases`, `try-it`, `check` |
| `.claude/agents/` | `buli-reviewer`, a second look at a change |

This file keeps what is true everywhere. When something about one area is worth remembering, put it
in that area's rule.

## Commands

```bash
pnpm app            # the desktop app in development, with the real Claude Code
pnpm daemon:demo    # a daemon with a scripted agent: no quota used, throwaway data in .buli-demo
pnpm dev            # the window in a browser, against the daemon above
pnpm typecheck      # TypeScript
pnpm test           # UI logic and module boundaries
pnpm test:rust      # the daemon, against the scripted agent
pnpm test:e2e       # the real UI and daemon in Chrome (run `cargo build -p buli-daemon` first)
```

Use `pnpm daemon:demo` with `pnpm dev` to check a change by eye. Tests never call the real Claude.

## Rules that keep it easy to change

- **Migrations are append-only** once someone has data: add one at the end of `MIGRATIONS`, never
  edit an old one. To change a `CHECK` or drop a column, write a `-- rebuild` migration; the
  tests in `store.rs` show a complete one.
- **The app never names a module** outside the two registries, and a module never imports another.
  `src/__tests__/architecture.test.ts` enforces it and lists the module ids.
- **Secrets go to the Keychain** through `secrets.rs`. Never to SQLite, a log or a session.
- **Nothing leaves the machine without a click**: a push, a merge, a reply to a user.
- `src/types.ts` mirrors what the daemon returns. It is written by hand: update both sides.
- **Never run `cargo fmt`.** The Rust code is not formatted with it: it would rewrite every file.
- Debug builds keep their data in `dev.buli.app.dev`, apart from the installed app.
