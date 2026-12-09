# Ask: Summary-first retrieval, streaming, and validation

Status: implemented with local supporting checks; hosted acceptance and deployment pending.

The implementation plan is
`/Users/rishit/.opencode/plan/voidnote/2026-12-08-ask-summary-streaming-and-validation.md`.
This slice follows the podcast failure recorded in
[staging performance evidence](2026-12-07-staging-performance.md).

## Intended behavior

```text
question → saved Summary sections → selected evidence only when needed
         → real incremental answer → source-fenced saved reply
```

The reply position shows one reduced-motion-aware activity indicator while
waiting. Received text replaces it and appends incrementally. Pending command
acknowledgement, provider execution, provisional text, and committed history
remain separate states internally; routine transitions do not produce competing
status sentences.

## Configuration

`src/config/assistant.ts` owns validation and new-turn defaults.
`wrangler.jsonc` records the selected staging settings. Changing a Worker
environment setting requires the normal configuration/version delivery path;
the application code does not need to change for each tuning adjustment.

| Variable                          |               Default | Accepted range                    |
| --------------------------------- | --------------------: | --------------------------------- |
| `ASSISTANT_MODEL`                 | Required when enabled | Nonempty model name               |
| `ASSISTANT_REASONING_EFFORT`      |                `none` | `none`, `low`, `high`             |
| `ASSISTANT_MAX_STEPS`             |                    24 | 2–48 for new turns                |
| `ASSISTANT_MAX_TOOL_CALLS`        |                    32 | 1–64                              |
| `ASSISTANT_MAX_CONTEXT_BYTES`     |               144,000 | 4,000–256,000                     |
| `ASSISTANT_MAX_TOOL_RESULT_BYTES` |                24,000 | 1,000–64,000; below context bytes |
| `ASSISTANT_MAX_OUTPUT_TOKENS`     |                 4,096 | 128–8,192                         |
| `ASSISTANT_TIMEOUT_MS`            |               180,000 | 1,000–180,000                     |
| `ASSISTANT_MAX_HISTORY_MESSAGES`  |                    30 | 1–100                             |

Bytes are serialized UTF-8 request/result bytes, not tokens. Steps include the
final synthesis invocation. These are execution ceilings, not desired work or
new provider-spending allowances. Explicit invalid settings fail with setting
names, without echoing their values. Disabled Ask does not validate unused
inference settings.

New turns pin the fully resolved policy with `assistant-skills-v9`; historical
omission defaults remain unchanged. Changing quotas affects subsequent turns.
The existing live enable/model gate can still stop work when inference is
disabled or its selected model changes.

## Retrieval and publication ownership

- `src/ai/assistant/context/summary.ts` reads selected saved Summary sections,
  pinned quotation/evidence IDs, and note-scoped annotation discovery. Paging
  reports omitted items. Stale Summaries return job/version/freshness metadata
  without prose; Ask falls back to current filtered transcripts.
- v9 contact research discovery returns identifiers/questions. Finding assertions
  and citations require the existing authorized `research_get` reader.
- `src/db/assistant/source-fences.ts` owns recursive dependency discovery.
  Admission accounts for the whole closure before exposing text, while publication
  retains the original roots and revalidates them transactionally. Root ownership
  matters: invalidating a recalled memory releases its exclusively inherited
  dependencies without discarding evidence also read independently.
- Read admission and retention are synchronous after asynchronous retrieval.
  Source-producing writes reserve capacity before dispatch, including provenance
  that gains revision pins. A post-commit acknowledgement failure remains
  uncertain and cannot authorize a fresh repeat.
- `src/ai/assistant/publication.ts` selects the final model step for v9.
  Historical turns retain their old narration classification.

The public bounds are 100 sources per tool and 256 distinct publication
dependencies. They include exact revision/contact/publication identities.
Internal research-publication validation has a separate 256-key bound; admission
unions those same keys across reads rather than mixing hidden snapshot work with
the number of public sources.

### Database paths

Summary question → `notes_get` → existing authorized analysis repositories and
the immutable Summary snapshot. Source-inspected counts are 8 SELECTs for the
initial Summary, 5 for a pinned Summary, and 10 plus one R2 GET for selected
evidence. These are code-path counts, not measured latency results.

Recursive artifact/memory/message read → existing scoped source-fence traversal.
Direct leaves require no added SQL. Isolated DB measurements were 2 statements
for a closure with either 1 or 30 transcript descendants. Publication measured
19/19/19 statements for 1/30/109 direct transcript sources, and 23/23 for 1/30
nested sources. These measurements do not establish hosted latency improvement.

The traversal retains workspace/actor and primary-key predicates and the
existing publication lock order. This slice adds no index or migration. Existing
source-generation/revision checks remain the publication authority.

## Observed rejection audit

Read-only staging telemetry was inspected for November 25–December 8, 2026.
This is a bounded historical audit, not an exhaustive inventory of all persisted
failures. Failure telemetry referenced 15 distinct Ask turns; history reads
exposed specific reasons for nine.

| Observed outcome                           |        Count | Assessment                                                             |
| ------------------------------------------ | -----------: | ---------------------------------------------------------------------- |
| Accumulated-source publication limit       |       1 turn | Reader/writer capacity mismatch; retain all revision dependencies      |
| Retrieval-narration wording rejection      |      4 turns | Replace brittle wording classification for new execution behavior      |
| Interrupted/uncertain inference            |      4 turns | Recovery outcome, not output validation; no automatic paid replay      |
| Invalid transcript cursor                  | 3 tool calls | Preserve scoped cursor validation; model must reuse issued handles     |
| Transcript unavailable                     |  1 tool call | Legitimate missing-source result                                       |
| Contact write research-provenance conflict | 4 tool calls | Preserve exact published finding identity; a URL is not an alias       |
| Summary source-evidence validation         |       2 jobs | Historical public reason does not identify the individual rule         |
| Research pre-publication failure           |       6 runs | Generic public error alone does not establish an over-strict validator |

No observed evidence justifies weakening authorization, revision conflicts,
literal quotation checks, source identity, or command receipts. Summary prose
compression is an editorial candidate for later measurement, not an established
cause of these two failures. Current Summary optional-action isolation already
preserves valid sibling results.

### Safe rejection diagnostics

- Ask handled tool rejections report `assistant.validation` with tool stage and
  stable domain reason. Oversized read output reports measured bytes and limit.
- Summary output exceptions carry a bounded reason (`shape`, `claims`, `citation`,
  `action`, `compression`, `inputBytes`, `analysisBytes`, or historical fallback).
  The publishing span records it before Workflow wraps a permanent failure.
- Execution telemetry emits Zod issue codes and counts, never issue paths,
  rejected values, custom messages, model text, or provider payloads.

## Verification ledger

- Node 24.23.0 and Bun 1.4.0 selected for local checks.
- Focused policy checks: 3 passed.
- Execution telemetry and usage-policy checks: 15 passed.
- Summary telemetry checks: 8 passed.
- Dedicated local PostgreSQL database `voidnote_ask_streaming_test` created on
  loopback port 55439 and confirmed empty before fixture use.
- Twelve v9 runtime regressions pass: final-step selection, atomic concurrent
  capacity, pre-write reservations, recursive evidence, research-validation
  deduplication, and root-owned invalidation.
- Eight retrieval/admission/output DB suites: 60 passed.
- Eight final publication/closure/research-memory/validation/lineage/profile/
  Summary-lock/repository DB suites: 77 passed. Fixture teardown left zero
  non-system database objects. The 137 passes are supporting local evidence.
- Independent standards review accepted the public APIs and explicit v9 prompt.
  Correctness review found and drove the recursive accounting/depth corrections;
  its final source follow-up found no remaining concrete blocker.
- The swallowed-error audit ran. Affected active-path catches preserve caller
  rejection, durable recovery, visible UI errors, or classified telemetry fallback.
  Legacy observer retries and an unused Summary trace helper remain historical
  caveats; the heuristic is not proof that all catches report.
- The first broad Worker run was interrupted after timeouts while the candidate
  changed. The serial run completed with 400 passes, two failures, and three
  environment-gated skips. The failures were an imprecise tool instruction and
  a test timing runtime startup as admission work. The prompt now names the
  exact Summary read; the timing test warms the runtime while preserving its
  held-SQL assertion. Both passed focused reruns (four prompt tests and one
  native admission case).
- The initially skipped production-composition case also passed with the
  isolated PostgreSQL database. Two unrelated environment-gated socket/TLS
  checks remain unrun in this slice. This is preserved broad-run evidence plus
  focused corrections, not a claim of a subsequent all-green full-suite run.
- `bun run check` passed: formatting, type generation, module boundaries, ESLint,
  and all seven TypeScript projects. Focused lint/format checks passed after
  the final prompt/test corrections.
- Final `CI=true bun run build:worker` passed. The initial non-CI build attempted
  an unauthenticated remote proxy; the existing CI configuration disables that
  unnecessary provider access.
- Built-preview `tests/e2e/assistant.spec.ts`: 13 passed. These mocked-client
  browser checks cover delayed history/admission, separate real received deltas,
  terminal handoff, duplicate suppression, reduced motion, Stop/late frames,
  reload, and account isolation. Hyperdrive's preview URL requires a password
  field even for the local trust-authenticated fixture.
- No hosted latency improvement, model-answer quality, provider usage export,
  or successful saved-podcast replay is established by these local checks.
- At the local implementation handoff, no new paid model turn, commit, push,
  or deployment had been performed.

## Delivery

Commit and staging delivery are authorized. At delivery start, staging ran
`9aafdbe92e3431f41e678dcadb9d97e3157abada`, containing newer Paper UI changes.
The candidate integrates that deployed baseline so the Ask update preserves it.
The GitHub Staging workflow remains the migration/deployment owner.

The compact citation-index transport from that baseline is retained at
`summaries.citationIndex`. Its implementation now belongs to
`src/server/summary/read.ts`: the same authorized `evidence(input)` operation
loads the pinned snapshot, then projects only evidence IDs and start times.
There is no additional SQL call, index, or change in identity scope. The
retired `server/analysis.ts` module stays retired.

Before integration, the full database gate passed 890 tests across 92 suites.
After porting the citation endpoint, all 54 auth-boundary checks and seven
analysis contract checks passed. The bounded server integration review found
no concrete blocker.

The deployed UI baseline is now integrated. Formatting, type generation, module
boundaries, ESLint, all TypeScript projects, staging Worker build and packaging
dry-run passed. The module-checker fixture hit its default five-second timeout
once, then passed its focused rerun without an assertion or code change.

The full merged staging-preview browser run passed 249 cases, failed one, and
skipped one. The failure exposed a fixture-authentication race between releasing
an old activity response and reloading under the next account. The fixture now
rejects a late old-workspace request with 403, retaining exact old/new scope,
fresh-ticket and socket-closure assertions. Both activity scenarios passed the
focused rerun, and independent review accepted that boundary. Other passed
browser evidence is retained; no product code changed for this correction.

Ask was committed as `b643cc3`; the deployed UI integration was committed and
pushed as `bae58241337ed6d8865337927badddd744a16c92`. Staging workflow
[48208674270](https://github.com/rishit-singh/VoidNote/actions/runs/48208674270)
passed source checks, Worker/database/auth tests, build and packaging, then
stopped before migration/deployment: 248 browser cases passed, two WebKit upload
reload cases failed, and one was skipped. Both failures were browser errors from
the shared fixture's synthetic activity-subscription 503 retry during reload;
the upload metadata, bytes and submission assertions passed.

The upload suite now supplies a scoped, schema-validated local activity lease and
quiet socket, preserving strict browser-error and upload assertions. This replaces
the ineffective network-idle wait: network quiet cannot rule out a scheduled
retry. Independent review accepted this suite-local correction. No database or
product path is changed.

A delivery-state recheck found transcript export already deployed at
`cbe45328977677baf0f9ce50e2aa1f61e5bfb26b` (staging run `48202976911`,
Cloudflare version `3acc51ef-39c2-48a8-b33e-0e125123dbed`). That baseline is
merged to preserve Download transcript. The repository merge retains the current
shared-lock reader and exclusive materialization fallback, adding only
`generation: run.transcriptGeneration` to each page under its existing lock.
Download → `loadTranscriptExport` → authorized `transcripts.page` still uses
one sequential call per at-most-100-turn, byte-bounded page, ordered by
`(sequence, order_key, id)` within the active workspace/run scope. This merge adds
no SQL, index or persistence; the existing active-page index remains applicable.
The generation projection and complete-file checks are verified through the
incoming database, formatter and browser cases.

Integrated source checks, all 25 transcript database cases, six Markdown cases,
staging build and packaging passed. The targeted Ask/transcript/upload browser run
passed 44 cases and exposed one cancellation-test ordering race: it released a
held response after DOM removal but before React effect cleanup. The fixture now
waits for the original request's cancellation before releasing it, preserving the
abort and no-download assertions. Both navigation/sign-out cases passed three
repeats (six passes). All upload cases passed in the integrated run, including
WebKit; the earlier quiet-socket candidate also passed 36 repeated upload cases.
Focused lint/format passed. No additional paid model turn was submitted.

### Successful staging delivery — December 9

[Staging run 48212928947](https://github.com/rishit-singh/VoidNote/actions/runs/48212928947)
deployed commit `f94a593fd423cd90ca3ab1c428cd4fa57bdd53a5` after all gates
passed: source checks, 415 Worker tests (one skipped), 892 database tests,
54 auth tests, staging build/packaging and 259 browser cases. Migration and the
health smoke test succeeded.

- Cloudflare version: `38fca7f2-53f5-4059-8db2-acb62f3d434f`.
- Cloudflare deployment: `bb0aa873-c1bf-4d1b-beaa-4a9fa07d5818`, serving 100%
  of traffic, independently confirmed through the deployment API.
- Health: `status: "ok"`, request `2e1617e1-5e44-49e3-a4c5-542baac82254`.
- URL: https://voidnote-staging.rsrishitsingh.workers.dev.

This supersedes the pending-delivery status above. Hosted paid-provider and
saved-podcast acceptance below remain separate and outstanding.

## Remaining hosted acceptance

The saved podcast's Summary is stale after correction/Undo advanced its source
generation. A Summary-first hosted replay needs a current saved Summary or
explicitly authorized regeneration, followed by the bounded Ask/follow-up
journey and usage/latency comparison. Staging delivery and additional paid
inference are separate actions. The broader research acceptance gaps remain
recorded in the staging evidence document.
