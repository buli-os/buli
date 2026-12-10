---
paths:
  - "crates/buli-daemon/src/store.rs"
---

# Migrations

- `MIGRATIONS` is append-only: add an entry at the end. Never edit, reorder or remove one, even to
  fix a typo. Databases that already ran it would not run it again.
- SQLite cannot change a `CHECK` or most constraints in place. Such a migration starts with
  `-- rebuild`: it runs with foreign keys off, copies the database aside first, and is refused if
  rows or columns would be lost. `REBUILD_SPACES`, in the tests of this file, is a complete example.
- Tables that belong to something reference it with `ON DELETE CASCADE`.
- Removing a feature leaves its tables in place.
- No secret in SQLite, in any column. Tokens go through `secrets.rs`.
- Then run `cargo test -p buli-daemon store`.
