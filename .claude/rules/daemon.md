---
paths:
  - "crates/buli-daemon/**/*.rs"
---

# The daemon (Rust)

- **Never run `cargo fmt`.** The code is not formatted with it: it would rewrite every file. Match
  the lines around yours.
- Methods are added as a match arm in `api.rs`, or in a module's `methods` and `rpc`. Read required
  parameters with `need(p, "key")?` and optional ones with `str_of(p, "key")`.
- After a write, call `self.changed()`: it tells the window to fetch the snapshot again. Without it
  the screen stays stale.
- SQL goes through `store.exec`, `rows`, `row` and `scalar_i64`, with `?` parameters. Never build a
  query from user text. Use `store.tx` when several writes must succeed together.
- Columns are `snake_case` in SQL and reach the window in `camelCase`. Columns ending in `_json`
  come back parsed, without the suffix.
- Errors are `anyhow`, and the message is shown to the user as it is. Say what happened and what to
  do: "This schedule never runs. Check the time or the cron expression."
- Nothing blocks the async runtime for long, and no lock is held across an `.await`.
- A new id is `new_id("prefix")`; times are `now_ms()`.
- Prompts, tool descriptions and messages sent to Claude are part of the product. Reread them as
  carefully as code.
