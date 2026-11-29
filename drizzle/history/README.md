# Reconciled migration history

The November 2026 merge joined two applied branches after migration `0006`.
SQL filenames, contents and journal timestamps from both branches are immutable.
The merged journal orders both histories by their original timestamps and assigns
unique contiguous indices: main's `0007_note_title_counters` is index 7,
research's `0007_analysis_foundation` through `0022_usage_receipts` are indices
8–23, and the new `0023_note_title_counters_bridge` is index 24. Journal indices
therefore no longer necessarily match SQL filename prefixes.

The active `meta/0007_snapshot.json` is research's original snapshot, preserving
the existing research snapshot parent chain through `0022`. Main's original
snapshot is preserved byte-for-byte at
`history/main/0007_snapshot.json`, outside the active `meta/` directory so
Drizzle does not see two snapshots with the same parent. The new
`meta/0023_snapshot.json` extends research's `0022` snapshot with main's exact
`public.note_title_counters` definition. Snapshots describe generation state;
the journal and SQL files control migration execution.

Drizzle selects unapplied migrations by timestamp. Production already applied
main's `0007` (timestamp `1795051280628`, SHA-256
`0b813c127cf742520d197b9d87a83df6fb3565ca0849a94026950d6b435b7269`).
Staging applied research migrations with later timestamps and thus skips main's
older table creation. The additive `0023` bridge creates the missing table,
constraints and private access policy, or leaves existing counter rows intact
when the table already exists. It follows `0022` in both environments.

Local verification: `bun scripts/verify-migration-history.ts`. This checks immutable SQL
against both merge parents, journal identities/order, snapshot ancestry and the
merged schema. It does not execute SQL or replace isolated database migration
tests for fresh, production-history and staging-history databases.

With exclusive ownership of the local PostgreSQL test slot on `127.0.0.1:55437`,
run `TEST_DATABASE_URL=<local-test-url> bun scripts/verify-migration-history-db.ts`.
The URL must name a `_test` database. The verifier creates and removes three
unique `_test` databases and temporary historical migration folders. It applies
authentic parent SQL/journals, compares migration receipt hashes and final
schemas, and verifies bridge replay preserves an existing counter, CHECK/FK
constraints, RLS and repeat-migration behavior. Supabase Auth is represented by
the minimal test-owned `auth.users(id)` fixture; this is local SQL evidence,
not deployed acceptance.
