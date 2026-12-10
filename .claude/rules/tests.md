---
paths:
  - "e2e/**"
  - "src/__tests__/**"
  - "crates/buli-daemon/tests/**"
---

# Tests

- Never call the real Claude or a live service. `crates/buli-daemon/tests/fake-claude.mjs` plays the
  agent, steered by markers in the message such as `[[ask]]`, `[[perm]]` or `[[slow]]`: they are
  listed at the top of the file. Sentry has a stand-in in `e2e/`.
- Use the lowest level that proves the behaviour: Vitest for logic, `crates/buli-daemon/tests` for
  anything the daemon decides, Playwright for what only shows in the window.
- The end-to-end specs share one daemon and run in order. Each builds on the state left by the
  previous ones, so one spec alone may fail where the whole suite passes. Run them all before
  concluding.
- They need `cargo build -p buli-daemon` first: they run the binary, not the sources.
- In Playwright, find elements by role and name, and use the helpers in `e2e/helpers.ts`. No fixed
  waits: wait for what the user would see.
- When a test fails, decide whether the behaviour or the expectation is wrong, and say which. Do not
  loosen an assertion just to make it pass.
