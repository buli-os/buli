<p align="center">
  <img alt="Buli" src=".github/assets/logo.svg" width="112">
</p>

<h1 align="center">Buli</h1>

<p align="center">
  <strong>Build your own IDE.</strong><br />
  A working desktop app for coding with AI agents, made to be taken apart and rebuilt around the way you work.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-FF6B2C"></a>
  <img alt="Platform: macOS 13 or later" src="https://img.shields.io/badge/macOS-13%2B-121317">
  <img alt="Built with Rust, Tauri and React" src="https://img.shields.io/badge/Rust%20%C2%B7%20Tauri%20%C2%B7%20React-121317">
</p>

<p align="center">
  <a href="#-quick-start"><strong>Start yours »</strong></a>
  <br />
  <br />
  <a href="#-the-sdlc-rebuilt-for-agents">The SDLC</a>
  ·
  <a href="#-make-it-yours">Make it yours</a>
  ·
  <a href="#-how-it-fits-together">Architecture</a>
  ·
  <a href="docs/modules.md">Modules</a>
  ·
  <a href="AGENTS.md">Guide for AI agents</a>
  ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/session-dark.png">
    <img alt="A session in Buli: the conversation with Claude, with the intent it wrote waiting for approval" src=".github/assets/session-light.png" width="100%">
  </picture>
</p>

## 🧱 A base, not a product

Every developer who works with agents ends up with their own way of doing it. One reviews each
diff, another reads only the tests. One runs ten worktrees at once, another wants a single
conversation. No editor fits them all, and a settings page never will.

So Buli is **not meant to be used as it is**. It is a complete app you fork, open with your coding
agent, and change until it is yours:

- **Keep** what fits: the hard parts are done. Sessions that survive a crash, worktrees, terminals,
  permissions, schedules.
- **Delete** what does not. A module is two folders and two lines.
- **Build** what is missing, by asking for it. The code, the docs and the tests are laid out so
  that an agent finds its way.

There is no plugin store and no extension API to wait for. The extension API is the source code.

## 🔁 The SDLC, rebuilt for agents

**This is the heart of Buli.** Agents write code in minutes. Deciding what to build, checking it and
shipping it still run at human speed. Let an agent loose without a process and you get a large diff,
built on a guess about what you meant, that someone has to read line by line.

Buli turns the software development lifecycle into something you can click through. It is inspired by
Anthropic's [AI-native SDLC playbook](https://claude.com/resources/articles/the-ai-native-sdlc-playbook),
and built around its central idea:

> Every stage commits an artifact the next stage can read.

Claude does the work of each phase and hands you something short to judge: an intent, a spec, a
list of findings. You correct it while it is still a paragraph, not two thousand lines of code.

```mermaid
flowchart LR
    idea(["💡 Idea or issue"]) --> plan["<b>Plan</b><br/>intent.md"]
    plan -->|"✋ you approve"| design["<b>Design</b><br/>spec.md, mockups"]
    design -->|"✋ you approve"| build["<b>Build</b><br/>plan.md, code, tests"]
    build -->|"✋ you approve"| review["<b>Review</b><br/>findings, tests"]
    review -->|"✋ you approve"| summary["<b>Summary</b><br/>summary.md"]
    summary --> ship(["🚢 Ship"])
    ship -.->|"what you learn starts the next one"| idea
```

| Phase | What Claude does | What you decide |
|---|---|---|
| 🎯 **Plan** | Asks what an analyst would ask, then writes `intent.md`: the problem, the expected outcome, who is affected, the constraints, the open questions | Is this the right problem? |
| 📐 **Design** | Writes `spec.md`: the approach, the decisions, the concerns it wants you to see. Draws mockups when there is a screen | Is this the right solution? |
| 🔨 **Build** | Writes `plan.md`: the files, the order, the tests that will prove it. Then codes, runs the tests and shows their real output | Is it ready to be reviewed? |
| 🔍 **Review** | Reviews the whole branch as a strict reviewer: findings ranked by severity, possible regressions, performance. Lists what only a person can check | Do the findings matter? Do the manual tests pass? |
| 📦 **Summary** | Writes what changed, why, and how to check it | Commit, push, open the pull request, merge |

### What makes it hold

- ✋ **Only you open a gate.** Claude can ask to move on, never approve itself. Approve, or request
  changes with a note and it revises the phase.
- 🚧 **No code before Build.** During Plan and Design, the daemon turns down Claude's editing
  tools. It is a check in the code, not only a polite request in a prompt.
- 🧾 **The trail is in git.** When you approve a phase, its document is committed under `intent/`, on
  the branch of the change. Months later, the reason is still next to the code.
- 🧪 **Proof before opinion.** Entering Review starts your end-to-end tests on their own, if the
  repository has some. You cannot approve it while a manual test is unchecked.
- 🧠 **One conversation from idea to summary.** There is no handoff to a new agent: Review
  follows from what you said in Plan.
- 📥 **Your attention goes to the gates.** Run several sessions at once, each in its own worktree. What
  waits for you lands in one list.

### ⚡ Fast track: just talk to Claude

Not every change deserves a spec. A typo, a question about the code, an idea to try, a bug you
already understand: choose **Fast track** when you create the session.

It is the equivalent of **a normal Claude Code session**: you ask, Claude does it. No phases, no
documents, nothing to approve. You still get what Buli adds around it: a worktree if you want
one, the changes, the terminal, and a conversation that survives a restart.

| | 🔁 SDLC | ⚡ Fast track |
|---|---|---|
| **Good for** | A feature, a risky change, anything you will have to explain later | A quick fix, a question, an experiment |
| **How it goes** | Five phases, four approvals | A conversation |
| **What is left** | The code, and why it is that way | The code |
| **When Claude can edit** | From Build | Right away |

Not sure? If you could describe the whole change in one sentence, take the fast track.

### Where it stops, and where you come in

The playbook covers more than Buli does. It goes on to deployment pipelines and to agents that watch
production and write the next intent. Buli stops when the branch is shipped: the way you deploy and
monitor is yours to plug in.

The phases are a starting point too. Yours may be Plan, Build, Ship, or have a security review
in the middle. Run `/change-phases` in Claude Code and describe your process. The instructions Claude
gets in each phase are in [`phases.rs`](crates/buli-daemon/src/phases.rs), in plain English.

## ✨ What you start with

<table>
  <tr>
    <td width="50%" valign="top">
      <img alt="Review: the findings Claude reported on its own changes" src=".github/assets/review.png"><br />
      <strong>🚦 Sessions with phases</strong><br />
      <sub>Plan, Design, Build, Review, Summary. Claude asks to move on, and you approve. Or take the fast track and just talk</sub>
    </td>
    <td width="50%" valign="top">
      <img alt="The Git Tree module: commits, branches and worktrees" src=".github/assets/git.png"><br />
      <strong>🌳 A worktree per session</strong><br />
      <sub>Agents work side by side without stepping on each other. See every branch, then commit, push and merge from one screen</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img alt="The IDE module: files, editor and a chat" src=".github/assets/ide.png"><br />
      <strong>📝 An editor with a chat</strong><br />
      <sub>Browse, search and edit the files, and ask about the lines you selected</sub>
    </td>
    <td width="50%" valign="top">
      <img alt="Needs review: everything waiting for you, in one list" src=".github/assets/inbox.png"><br />
      <strong>📥 One list of what needs you</strong><br />
      <sub>Questions, permissions and work to approve, from every project. Answer without opening the session</sub>
    </td>
  </tr>
</table>

And the rest of the base:

- ♻️ **Nothing is lost**: a background daemon owns the sessions. Close the window, agents keep working
- ✋ **Permissions**: ask each time, accept edits, or let Claude decide, with "always allow" rules per project
- 🧠 **Brain**: each project keeps what its sessions taught, in Markdown files Claude updates after a conversation. Every change can be reverted
- ⏰ **Automations**: a prompt on a schedule, such as a nightly test run or a morning digest
- 🖥️ **Side panel**: changes, files, terminal, an in-app browser
- 📱 **iOS Simulator**: you and Claude drive the same one
- 🐛 **Issues**: your own tickets, or those synced from Sentry. Off until you turn it on in Settings
- 🎙️ **Dictation**: hold a key and speak, transcribed by macOS
- 🗒️ **Notes**: to-dos you can send to a new session
- ⌘ **Keyboard first**: ⌘K for everything, ⌘N for a session, light and dark themes

## 🚀 Quick start

You need **macOS 13 or later**, [Node.js](https://nodejs.org) 22 or later with
[pnpm](https://pnpm.io), [Rust](https://rustup.rs), the Xcode command line tools
(`xcode-select --install`), and [Claude Code](https://claude.com/claude-code) signed in to your
account.

**1. Fork this repository**, so that you have somewhere to keep your version, and clone your fork.

**2. Run it.** The first build takes a few minutes.

```bash
cd buli
pnpm install
cargo build -p buli-daemon
pnpm app
```

**3. Open the folder in Buli itself.** Create a project on your clone, start a session, and ask for
your first change. You are now building your IDE in your IDE. 🎉

Or let your coding agent do all of it. Open your clone in it and paste:

```text
This is Buli, a base for building my own IDE. Read AGENTS.md, install what is missing, and run the
app. Then interview me about how I work, one question at a time: how I start a task, how I review,
what I do in the terminal, what annoys me in my current tools. Propose three changes that would
make it fit me, and wait for my choice before you write any code.
```

Happy with it? Install it next to your other apps:

```bash
make build      # builds Buli.app, puts it in /Applications and opens it
```

The development app and the installed one keep separate data, so you can break one while you work in
the other.

### Just looking?

Try the window in a browser with a scripted agent. No Claude account, no quota, throwaway data:

```bash
pnpm daemon:demo    # in one terminal
pnpm dev            # in another, then open http://localhost:1420
```

## 🎨 Make it yours

Ask for the change in your own words. Some to start from, and where they land:

| Say this to your agent | What changes |
|---|---|
| "I don't write specs. Make it Plan, Build, Ship." | `crates/buli-daemon/src/phases.rs`, `src/types.ts` |
| "Remove Issues and Notes, I'll never use them." | `src/modules`, `crates/buli-daemon/src/modules` |
| "Give it a denser look, with my terminal's colours." | `src/styles.css` |
| "Open on what needs my review, not on the overview." | `src/App.tsx` |
| "Pull my tickets from Linear instead of Sentry." | `integrations.rs`, the `issues` module |
| "Run the linter before every commit it makes." | `crates/buli-daemon/src/ship.rs` |
| "Let me run Codex in a session too." | `agent.rs`, `agents_detect.rs` |
| "Add a screen with the state of my deployments." | A new module |

[AGENTS.md](AGENTS.md) tells your agent where things are and which rules keep the base easy to
change. Claude Code reads it on its own, through `CLAUDE.md`, along with the rules of the area it is
working in. It also comes with commands for the usual jobs:

| In Claude Code | What it does |
|---|---|
| `/customize` | Asks how you work, proposes changes, makes the ones you pick |
| `/new-module` | Adds a screen of your own, with its data and its tests |
| `/remove-module` | Takes a feature out of the code |
| `/change-phases` | Changes the steps from idea to shipped |
| `/try-it` | Shows a change running, with a scripted agent |
| `/check` | Runs the tests that match what changed |

They live in [`.claude`](.claude). Change them too.

### Modules

A module is a feature in its own folder: a screen, its data, its shortcuts. The app knows modules
only through a registry, and a test fails if one starts to depend on another. That is what makes
them safe to delete.

```tsx
export const bookmarks: BuliModule = {
  id: "bookmarks",
  name: "Bookmarks",
  description: "The links of a project.",
  icon: Bookmark,
  Screen,
  nav: { label: "Bookmarks", slot: "list" },
};
```

[docs/modules.md](docs/modules.md) builds this one from start to finish, table included.

### Your repositories

Put a `buli.yaml` at the root of a repository to say how it is run and tested. Without one, Buli
looks at `package.json` and `Cargo.toml`.

```yaml
run:
  - label: Dev server
    command: pnpm dev
    resource: port:3000   # Buli warns when another session uses it
e2e:
  command: pnpm test:e2e
```

## 🧩 How it fits together

```mermaid
flowchart LR
    you(["🧑 You"]) --> app["<b>Window</b><br/>React in Tauri<br/>src · src-tauri"]
    app <-->|"RPC + WebSocket<br/>127.0.0.1"| daemon["<b>Daemon</b><br/>Rust<br/>crates/buli-daemon"]
    daemon <--> db[("SQLite")]
    daemon <--> claude["🤖 Claude Code<br/>one process per session"]
    claude <-->|"MCP: plans, reviews,<br/>questions"| daemon
    claude --> work["🌳 Your repositories<br/>one worktree per session"]
    daemon --> work
```

- **The daemon owns everything** and outlives the window. A test kills it in the middle of an answer
  and checks that nothing is missing afterwards.
- **The window holds nothing durable.** It is a plain web app, which is why it also runs in a browser.
- **Agents are the real Claude Code**, with your account, your `CLAUDE.md`, your skills and your MCP
  servers. Buli adds its own tools, so plans and reviews come back as structured screens.

```
src/                        the window
  components/               sessions, sidebar, side panel, settings
  modules/                  one folder per module
crates/buli-daemon/         the daemon
  src/modules/              the daemon half of each module
  tests/                    its tests, and the scripted agent
src-tauri/                  the macOS shell: menu, dictation, in-app browser
e2e/                        tests of the real window and daemon
docs/                       how modules work
.claude/                    rules, skills and a reviewer for Claude Code
```

**Built with** Rust, Axum, SQLite, Tauri, React, TypeScript, Vite, CodeMirror and xterm.js.

## 🧪 Tests

Change things boldly: the tests run against a scripted agent, so they are fast and never use your
quota.

| Command | What it checks |
|---|---|
| `pnpm typecheck` | TypeScript |
| `pnpm test` | The window's logic, and the boundaries between modules |
| `pnpm test:rust` | The daemon: sessions, git, phases, permissions, modules |
| `pnpm test:e2e` | The real window and daemon, in Google Chrome |

When your version is meant to behave differently, change the test with it.

## 🔒 Your data

- Everything is in `~/Library/Application Support/dev.buli.app`, on your Mac. There is no Buli
  server, no account and no telemetry.
- Claude Code sends your conversations to Anthropic, under your own account, as it does in a terminal.
- The daemon listens on `127.0.0.1` only, behind a token.
- Keys for integrations are in the macOS Keychain.
- **New sessions start in auto mode**: Claude works without asking, and its own checks stop what
  looks risky. Prefer to be asked? Change it in **Settings → General**.

## 🗺️ What is not there

Better to know before you start:

- **macOS only.** Dictation, the Keychain and the Simulator are tied to it. The daemon and the window
  are the portable parts.
- **Claude Code only.** Codex, Gemini and OpenCode are detected, not driven yet.
- **No signed download and no automatic updates.** You build your own, that is the point.
- **Your fork will drift** from this repository. Take the changes you want, leave the others.

## 🤝 Contributing

Keep your workflow in your fork, and send back what makes the base better for everyone: fixes,
clearer seams, another agent, another platform. [CONTRIBUTING.md](CONTRIBUTING.md) has the details.

Built something unusual with it? Open an issue with a screenshot. Seeing how others work is half
the fun.

## 📜 License

[MIT](LICENSE). Take it, change it, rename it, ship it, sell it.
