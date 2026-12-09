# Transcript Markdown download

## Scope and ownership

Restore Download transcript for finalized recordings and format the complete saved
transcript in the browser. This replaces the opt-in export flag documented in the
November 14 recording reset. Original utterances, correction/Undo mappings and
playback remain authoritative; export does not rewrite or save them.

```text
Transcript button → scoped tRPC page reads → generation check
  → shared passage/speaker formatting → local Markdown Blob → browser download
```

- `components/recording/transcript-download.tsx`: interaction, identity lifetime,
  visible failures, cancellation and Blob URL cleanup.
- `queries/transcript-export.ts`: fresh, sequential, click-triggered reads through
  generated query options. No optimistic or incomplete editor cache is exported.
- `lib/transcript/index.ts`: explicit public API for pure Markdown and presentation.
  Passage grouping reuses `lib/transcript-passages.ts`.
- `NoteEditor` → `ProcessingPanel` → `TranscriptEditor`: pass the displayed note
  title without another query. Capture that title at the download click.
- `contracts/transcript-corrections.ts` and the existing correction repository:
  expose the already-read `transcriptGeneration` as `generation`. Old consumers
  can ignore it. An export refuses an absent generation rather than silently
  assuming that an older server supplies consistent pages.

## Database/performance contract

User download → `loadTranscriptExport` → `transcripts.page` →
`createTranscriptCorrectionRepository().transcript(principal, workspace, note, run, cursor)`.
The existing reader authorizes membership and note access and fences the finalized
run and recording on every page. Existing initialization remains in its owner.

Pages are at most 100 turns and additionally byte-bounded. Follow `nextCursor`
until null, never infer completion from a short page. P pages require P sequential
RPC calls; no per-turn/person query, prefetch-on-render, provider call, or new
persistence. Warm repository reads currently use six statements per page (transaction
control is counted separately in hosted telemetry). The generation projection adds
no SQL. Rendering the restored button adds no request.

Scope is workspace/run plus active segments; ordering and cursor are
`(sequence, order_key, id)`. Migration `0005_transcript_corrections.sql` already
defines the matching partial `transcript_segments_page_idx` on
`(workspace_id, run_id, sequence, order_key, id) WHERE active`, alongside the active
lineage uniqueness constraint. No SQL/index/planner change is proposed.

Transient export page queries use zero stale/GC time and no automatic retry. A
failed page asks for a deliberate new download, starting at page one. Export does
not populate the editor's infinite query. The complete file necessarily occupies
client memory; response pages are bounded and inactive export queries are evicted.
No web worker or streaming-file abstraction is justified by measurements yet.

## Consistency and recovery

Pin the first returned generation. A changed generation on a subsequent page
discards the draft. The reader returns generation under the same transaction lock
as the data, so a correction cannot race inside that page. A change after the last
read does not invalidate the historical snapshot just downloaded. Person display
names are live joined labels, not generation-pinned profile metadata.

Pending local corrections disable starting an export. Duplicate clicks share one
in-flight operation. Navigation/unmount aborts its active query; identity changes
also cancel the outgoing query runtime and reject late results. No file is emitted
on page failure, invalid/repeated cursor, changed generation, or empty speech.
Retry does not submit a mutation. All error details remain visible at the button.

## Verification and delivery

Local supporting evidence:

- Six pure formatter tests passed under Node 24.23.0.
- All 25 transcript-correction Postgres tests passed on a newly initialized,
  dedicated Postgres 17 cluster. Warm export reads for 1/109/1001 turns used
  1/2/11 page calls and 6/12/66 repository statements, with ordered full coverage.
  Page generation follows correction and Undo.
- All 54 authentication/transport tests passed.
- All seven TypeScript targets passed after fixing a circular inference error in
  the cursor loop with an explicit page type derived from the existing tRPC client.
- Formatting passed. The module-boundary scan passed; its test initially exceeded
  five seconds under concurrent checks and passed on rerun without relaxed assertions.
- The full ESLint scan identified loader typing/import/spacing and one test
  `require-await` issue. After fixing them, ESLint passed for all affected files.
- Independent correctness and simplification source reviews found no blocking
  issue. Removed the duplicate identity-keyed download wrapper; the keyed editor
  already owns that subtree. Reviewers could not run shell diff checks.
- The swallowed-error audit flagged the existing download catch: it reports to the
  user via the inline alert; late results after scope disposal are intentionally
  discarded.

The first broad Worker run had timing failures and was interrupted. A serial retry
was also interrupted when broader local verification encountered resource limits.
The full DB run hit PostgreSQL `No space left on device`; the filesystem had only
178 MiB available. Those interrupted suites are not passes. Preserve the focused
successful evidence and complete remaining gates in an environment with disk space.

Mandatory browser cases cover actual file contents and filenames, cross-page
grouping, correction/Undo, mobile and desktop with Ask open, no eager export reads,
failed/changed/repeated-cursor pages, fresh retry, empty speech and abort on
navigation/sign-out.

[CI run 48195197007](https://github.com/rishit-singh/VoidNote/actions/runs/48195197007)
passed formatting/lint/types, the full Worker, database and auth suites, production
build and packaging. Browser verification failed: four new error-state assertions
matched both the transcript alert and Next.js's route announcer; they now scope to
the Transcript tab panel. Activity wakeup and assistant account-switching cases
also failed and require separate diagnosis. Complete browser acceptance is pending.
The successful mobile/desktop download screenshots were inspected: the button fits
the transcript container, including with the desktop Ask pane open.

After the selector fix, the local Node 24 production build passed with `CI=true`
(the existing configuration disables remote binding setup for CI). All 20
`transcript-corrections.spec.ts` cases passed against that built Worker on port
8793, including downloaded contents, saved corrections/Undo, all pages, retries,
empty speech, mobile/desktop layout and navigation/sign-out cancellation. The
test changes also passed TypeScript, ESLint and formatting.

The combined activity/assistant/transcript run finished with 31 passes and two
failures outside the transcript slice: `activity.spec.ts:283` received an outgoing
workspace request after its fixture switched identity, and `assistant.spec.ts:859`
timed out opening the panel (including context teardown). The original CI
activity-coalescing and assistant-account cases passed locally. Independent review
identified fixture synchronization gaps in those original failures; exact CI
interleavings remain unconfirmed. These findings are recorded on PR #22 for the
activity/Ask test owners. The combined suite is not a pass.

This branch is isolated from the concurrent server session. The PR targets
`fix/database-domain-performance` so its diff contains only transcript export.
Hosted acceptance and deployment are separate from local/browser-fixture evidence.

## Staging integration

PR #22 follow-up [CI run 48199167256](https://github.com/rishit-singh/VoidNote/actions/runs/48199167256)
passed every gate, including the complete browser suite. This supersedes the
original candidate's pending-CI status above; PR #22 is ready for review.

The user subsequently authorized staging delivery. Cloudflare's active deployment
was `fbd7f15e-73b0-4ecb-9f2b-9dfe48d20fb5`, from staging CI `48024090655`,
commit `9aafdbe`. That revision contains PR #21's newer Paper UI and diverges from
PR #22's database-performance base.

`release/transcript-markdown-staging` starts at that deployed revision and applies
only the transcript commits. The repository conflict preserves staging's existing
transaction/lock/materialization and adds just the generation field. The module
policy adds only the transcript public boundary. `NoteEditor` retains the deployed
UI and gains the title prop. There are no new migrations.

On this integration, all 23 transcript database tests passed in a newly created
dedicated Postgres 17 test database. The same 1/109/1001-turn exports used 1/2/11
pages and 6/12/66 repository statements. Prior evidence above belongs to the
original PR #22 candidate; integrated checks and delivery are recorded separately.

Integrated `bun run check`, staging build and staging packaging dry-run passed.
The installed preview harness uses local production-shaped bindings around the
built staging assets; it does not select bindings via `PLAYWRIGHT_WORKER_ENV` on
this older base. All 24 Chromium transcript/Ask-layout cases passed through that
harness. Required provider calls were mocked by the fixtures, as in the existing
browser suite. A packaging disk-space failure was resolved by removing only this
worktree's generated `.next/cache` and rerunning successfully.
