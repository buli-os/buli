---
paths:
  - "src-tauri/**"
---

# The desktop shell (Tauri)

- Keep it thin. It starts or finds the daemon and gives access to macOS: menu, folder picker,
  dictation, in-app browser. Logic belongs to the daemon.
- The daemon outlives the window. Nothing here may stop it when the app closes or is reinstalled.
- A new Tauri command or plugin needs its permission in `capabilities/default.json`.
- `dev.buli.app` names the data folder and the Keychain entries. Changing it makes existing data and
  sign-ins unreachable: ask first.
- `pnpm dev` does not run this code. Check a change here with `pnpm app`.
- `staging/` and `gen/` are generated. Do not edit them.
