---
name: remove-module
description: Delete a module from Buli's code (ide, git, issues or todos). Use when the user does not want a feature at all, rather than only hidden.
argument-hint: "[module id]"
---

# Remove a module

The module to remove: $ARGUMENTS

If none is given, list those in `src/modules/registry.ts` and ask.

1. Mention that Settings → Modules turns it off without touching the code. Go on if they want it
   gone.
2. Check that git has no uncommitted changes, so the removal can be undone. If it has, ask first.
3. Read "Remove one" in `docs/modules.md`: `issues` has a tie outside its folder.
4. Delete its two folders (`git` is `git_tree` in the daemon), its line in `registry.ts`, and its
   `pub mod` and its entry in `ALL`.
5. Run `pnpm typecheck` and `cargo check -p buli-daemon`, and follow the errors. Then search for its
   id and its method names: prompts, settings and `fake-claude.mjs` are not checked by a compiler.
6. Remove its tests and its id from the tests that list modules. Other end-to-end specs may open its
   screen.
7. **Leave its migrations in `store.rs`.** Databases already ran them.
8. Update `docs/modules.md` and `README.md`, then run the `check` skill.
