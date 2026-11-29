# Usage-only execution

## Decision

Remove prepaid monetary allowance enforcement from Assistant, research, summaries,
and connectors. Provider credentials, authorization, feature flags, and per-run
token/tool/time limits remain required.

```text
authorize → claim unique execution → provider → result + observed usage
```

New work does not require budget IDs, rate IDs, credit reservations, or dollar
estimates. Keep actual token counts and authoritative provider units. Missing
usage remains unknown.

Historical budget ledgers and receipts remain available. Legacy submitted
operations must not become eligible for another paid call during this cutover.
Late usage and exact retries retain their original operation identity.

## Delivery boundary

Implementation and local verification are complete. No paid provider calls,
remote migrations, or deployment are part of this pass. The queued staging
research run must be explicitly handled before a later deployment: activating
its startup fix can resume paid background work automatically.

## Essential verification

- Valid model/provider configuration works without budget or rate settings.
- Disabled features, missing credentials, and invalid scope still reject work.
- Duplicate/concurrent execution claims cannot submit twice.
- Unknown outcomes stay recoverable; recording usage does not rerun a provider.
- Actual usage is idempotent and independent of allowance totals.
- Historical queued/submitted/completed identities remain compatible.

Run focused tests and normal type/lint/build checks; do not substitute local
mocked checks for real-provider product acceptance.

Verified locally so far:

- Ten isolated PostgreSQL usage-receipt tests passed, including concurrent
  cross-ledger claims, nested transaction rollback, above-estimate usage,
  immutable identities, and late historical settlement.
- V3 Firecrawl operation replay passed with mocked provider I/O and real
  PostgreSQL: retained evidence, diagnostics, and usage without another call.
- Model/provider configuration checks pass without allowance or rate settings.
- The Worker production build and repository-wide ESLint passed.
- 131 focused worker runtime checks and two PostgreSQL summary recovery checks
  passed. These are local supporting checks, not hosted provider acceptance.
- The remaining three database fixture suites passed (18 checks) after replacing
  budget assumptions with usage receipts. All TypeScript project checks passed
  across the initial run and affected-project reruns. Changed-code formatting
  was checked; its sole remaining summary repository formatting issue was fixed.

New storage is introduced by `drizzle/0022_usage_receipts.sql`. Apply this
additive migration before deploying callers that use `src/db/usage`.
