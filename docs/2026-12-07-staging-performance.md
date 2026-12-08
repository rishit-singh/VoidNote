# Staging performance delivery and measurement

## Candidate

- Commit: `4ca239044b242fdd5d91c6f2cf954dbfda6dd6da`.
- Branch: `fix/database-domain-performance`, pushed to origin.
- Authorized staging workflow:
  <https://github.com/rishit-singh/VoidNote/actions/runs/47788328702>.
- This workflow passed formatting/lint/types, Worker, database and auth tests,
  build and packaging. Browser checks finished with 244 passes, one failure and
  one feature-flag skip. Migration and deployment were skipped.
- Cloudflare confirmed the pre-deployment staging version as
  `29fe0580-6b95-4b81-b19d-e45be3502e37`, deployed December 5 at 21:29:53 UTC.

Implementation and local verification:
[database performance ledger](2026-12-06-database-performance.md).

## Observed pre-deployment traffic

Logfire project `dev`, service `voidnote`, environment `staging`, December 7,
08:45–09:15 UTC. Database spans were joined to their immediate parent by trace ID
and parent span ID. Query counts come from `voidnote.db.query_count`.

| Parent operation          | Database spans | Database median | Mean SQL count |
| ------------------------- | -------------: | --------------: | -------------: |
| `trpc.activity.changes`   |            373 |          427 ms |              4 |
| `trpc.activity.subscribe` |            345 |          286 ms |              3 |
| `trpc.assistant.history`  |              9 |        1,072 ms |              8 |
| `trpc.transcripts.page`   |              3 |        1,051 ms |              8 |
| `trpc.summaries.history`  |              3 |          719 ms |              6 |
| `trpc.summaries.overview` |              3 |        1,336 ms |              8 |

These are ambient traffic observations, not a controlled same-fixture benchmark.
The small foreground samples cannot establish a reliable tail percentile.
They measure database-operation duration, not click-to-render time. Recent sampled
Summary/transcript calls included a note with an empty transcript, so they cannot
stand in for saved-summary rendering or populated-transcript acceptance.

## Remaining measurement

Authenticated controlled reads must use the same scope, fixture, page limits and
concurrency before/after where available. Report cold/first-read observations
separately from repeated reads; do not describe a browser reload as a guaranteed
cold database cache. Keep SQL, total RPC, rendering and provider duration separate.
Reuse saved results rather than generating repeated paid AI work for read timing.

Safari staging currently needs sign-in. Chrome's automation profile is in use by
another process. Real-provider podcast acceptance and provider usage/telemetry
verification remain outstanding.

## Delivery retry investigation

The CI failure was WebKit's lost legacy-initialize upload recovery case: its
functional assertions passed, but the strict page-error assertion captured an
Activity subscription access-control error. No CI browser artifact was retained;
the staging workflow now uses the existing production workflow's diagnostic
artifact upload convention.

Five unchanged local repetitions passed. A bounded pre-reload network drain now
separates the established lost-response state from unrelated shell requests.
All eight lost-response cases passed in the affected file's local rerun, with
metadata and page-error assertions unchanged. The untouched headerless-WebM case
then stalled before submission locally, including an isolated retry.

Instrumented WebKit runs identified expensive sequential Blob reads in the
installed metadata tokenizer. For the 218,964-byte headerless fixture:

| Diagnostic                     |   Before |   After |
| ------------------------------ | -------: | ------: |
| Native Blob reads              |    1,625 |       6 |
| Cumulative native read time    | 1,830 ms |   52 ms |
| Bytes returned by native reads |  238,129 | 437,852 |

These are individual local diagnostic runs, including upload hashing, not hosted
latency benchmarks or proof that every prior timeout had the same cause.
`src/lib/recording-duration.ts` now retains one 64 KiB read-ahead window per parse.
Logical reads and physical reads each retain a 32 MiB cumulative budget; the
8 MiB requested-allocation limit and cancellation checks remain enforced.
The cache exchanges additional bounded I/O for far fewer native read operations.
Scan-heavy large files can exhaust the physical budget earlier than before.
Container timing remains authoritative for headerless WebM; no native first-cluster
estimate is pinned to an upload. No database path is affected.

After removing instrumentation, all 12 upload-compatibility browser cases passed
against the built staging Worker preview, including lost-response recovery and
headerless upload/playback/reload. All 11 duration tests passed under Node 24.
The staging build and full `bun run check` passed. Independent correctness review found no blocking issue;
large-file read-ahead acceptance and isolated logical-cache-budget exhaustion
remain additional coverage opportunities.
