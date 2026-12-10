---
name: try-it
description: Run Buli with the scripted agent and look at a change in the real window, without using the user's Claude quota or their data. Use after any change that can be seen.
---

# Try a change

1. Start both in the background:

   ```bash
   pnpm daemon:demo   # 127.0.0.1:4317, data in .buli-demo, scripted agent
   pnpm dev           # http://localhost:1420
   ```

   If a port is taken, an earlier run is probably still there. Check what holds it before stopping
   anything: the user may have started it.
2. Open http://localhost:1420 with the browser tool you have. Without one, write a short Playwright
   script outside the repository (`channel: "chrome"`), take a screenshot and look at it.
3. A new demo is empty. Create a project in the window, or with RPC:

   ```bash
   curl -s http://127.0.0.1:4317/rpc -H "authorization: Bearer dev" -H "content-type: application/json" \
     -d '{"method":"snapshot","params":{}}'
   ```

   Point it at a throwaway git repository, never at one of the user's: sessions create branches and
   worktrees there.
4. Steer the scripted agent from the message: `[[ask]]`, `[[perm]]`, `[[slow]]`, `[[crash]]`. The
   list is at the top of `crates/buli-daemon/tests/fake-claude.mjs`.
5. Look at the change in both themes, and empty as well as filled.
6. The window reloads by itself. After a change in Rust, restart `pnpm daemon:demo`.
7. Stop what you started.

The menu, dictation, the folder picker and the in-app browser only exist in the desktop app: use
`pnpm app`, which runs the **real** Claude Code.
