# Contributing

Buli is meant to be forked and reshaped. Most of what you build belongs in **your** copy, and needs
nobody's approval.

## What belongs here

- Bugs, crashes, lost data.
- What makes the base easier to change: clearer seams, better docs, faster tests.
- Support for another agent CLI or another platform.
- A module that many people would start from.

A feature that suits one way of working is better kept in your fork. Open an issue to show it: it
helps others to see what can be done.

## Before a pull request

```bash
pnpm install
cargo build -p buli-daemon
pnpm test:all      # typecheck, UI, daemon, end to end (needs Google Chrome)
```

- One subject per pull request, with a test when the behaviour changes.
- The tests use a scripted agent (`crates/buli-daemon/tests/fake-claude.mjs`). Never make them call
  a real model or a live service.
- Read [AGENTS.md](AGENTS.md) for where things are. It is written for AI agents and works for
  people too.

Code written with an AI is welcome. You are the one who read it, ran it and answers for it.

## Security

Do not open a public issue for a vulnerability. Use **Security → Report a vulnerability** on the
repository.
