---
paths:
  - "src/modules/**"
  - "crates/buli-daemon/src/modules/**"
---

# Modules

- A module never imports another one. The app reaches modules only through `registry.ts`, `host.tsx`
  and `types.ts`; the daemon only through `modules::ALL`. `src/__tests__/architecture.test.ts` fails
  otherwise: fix the dependency, not the test.
- When a module needs something from another, use a capability (`provides`, in `types.ts`). The
  caller must still work when nobody provides it.
- The id is the same on both sides (the Git Tree folder is `git` in the window and `git_tree` in the
  daemon, with the id `git`).
- A module that is off leaves no trace: no entry, no shortcut, its methods refused, its background
  work stopped in `on_disable`. Its data stays.
- `default_on`, in the daemon half, is the only place that says whether a module starts on.
- If the contract in `types.ts` lacks something, extend it for every module rather than adding a
  special case to the app.
- Styles live in the module's own `styles.css`, with a class prefix of its own.

The full guide is `docs/modules.md`.
