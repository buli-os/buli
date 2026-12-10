---
name: new-module
description: Add a module to Buli, a feature with its own screen, data and sidebar entry. Use when the user wants a new screen or tool inside Buli.
argument-hint: "[what the module does]"
---

# Add a module

The module to add: $ARGUMENTS

Read `docs/modules.md` (a complete example) and the `todos` module, the shortest real one.

1. Settle three things, asking only if the request leaves them open: what the screen shows, whether
   its data belongs to a project or a space, and whether it makes sense outside Development spaces.
2. Choose a short lower-case id, the same on both sides.
3. Build it in this order. Skip 1 and 2 if it stores nothing.
   1. the table, at the end of `MIGRATIONS` in `crates/buli-daemon/src/store.rs`;
   2. the daemon half, `crates/buli-daemon/src/modules/<id>/mod.rs`, then `pub mod` and `ALL` in
      `modules/mod.rs`;
   3. the window half, `src/modules/<id>/index.tsx`, then `allModules` in `src/modules/registry.ts`.
4. Check that its shortcut is free: search for `shortcuts:` in `src/modules` and read the keys
   handled in `src/App.tsx`.
5. Add the id to the three tests that list modules: `src/__tests__/architecture.test.ts`,
   `src/__tests__/modules.test.ts` and `crates/buli-daemon/tests/modules.rs`. The switches counted in
   `e2e/10-modules.spec.ts` go up by one.
6. Test its logic, and its methods through `dispatch` as `crates/buli-daemon/tests/todos.rs` does.
7. Look at it with the `try-it` skill: empty, filled, in both themes, and turned off in Settings.
8. Add it to the table in `docs/modules.md`, then run the `check` skill.
