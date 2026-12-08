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

## Successful staging delivery — December 8

- Corrected candidate: `34e3abb09af5046f303775c5667f5b27e7fc3d2f`.
- [Staging run 47966904784](https://github.com/rishit-singh/VoidNote/actions/runs/47966904784)
  passed all gates, applied migrations, deployed and passed the health smoke test.
- Browser gate: 245 passed, one feature-flag skip. Worker tests: 367 passed,
  zero failed. Auth tests: 54 passed, zero failed. Database tests, formatting,
  lint/types, staging build and packaging also passed.
- Delivery artifact records Cloudflare version
  `b4d784e1-f31f-4fb3-890f-b38496975b69`.
- Cloudflare's deployed-state API independently confirmed that version serving
  100% of staging traffic, created December 8 at 02:13:54 UTC.
- Hosted authenticated latency and real-provider podcast acceptance remain
  outstanding; successful delivery and preview tests do not establish those.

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

Chrome authenticated staging access became available after delivery. Real-provider
podcast acceptance and provider usage/telemetry verification are in progress.

## First post-deployment read sample

December 8, 02:14–02:17 UTC, same workspace and empty-transcript note
`bbf8b022-4809-451b-930a-23bae2543b73` used in recent baseline samples.
These small samples include initial UI requests and three sequential same-URL,
uncached HTTP repeats; they are not a controlled load test.

| Operation        | DB samples | DB median | Mean SQL count | Earlier ambient SQL count |
| ---------------- | ---------: | --------: | -------------: | ------------------------: |
| Activity changes |          2 |    181 ms |              1 |                         4 |
| Summary history  |          4 |    613 ms |              5 |                         6 |
| Summary overview |          4 |    577 ms |              5 |                         8 |
| Transcript page  |          4 |    872 ms |              7 |                         8 |

Sequential browser fetch medians (three responses each, HTTP 200):
transcript 1,134 ms; Summary overview 786 ms; Summary history 763 ms.
These include network/HTTP/auth and body download, not rendering. The first UI
resource timings were respectively 1,524, 1,221 and 2,316 ms.
The sample confirms lower statement counts on the deployed paths, but does not
establish saved-content rendering speed or reliable latency percentiles.

Populated saved-note reads used `4b3f1207-e176-450f-9288-5f65534c4120`,
Summary job `85ae8689-5938-4ad4-b0d7-c3d059a47c2b` and Ask thread
`c5f4dba6-93c7-4bea-b06d-6b6a8e7f38f3`, December 8, 02:19:43–02:20:05 UTC.
Three sequential repeats each returned HTTP 200:

| Read                  | Browser median | Response bytes | SQL count |
| --------------------- | -------------: | -------------: | --------: |
| Transcript first page |       1,179 ms |        102,220 |         8 |
| Summary overview      |         682 ms |            618 |         5 |
| Summary history       |         669 ms |            349 |         5 |
| Summary result        |       1,361 ms |          8,864 |         7 |
| Summary evidence      |       1,099 ms |         83,230 |         7 |
| Ask history           |       1,733 ms |         29,169 |         6 |

The populated transcript path still uses eight SQL statements. Ask history's DB
median was 719 ms, versus 1,733 ms whole-fetch median: SQL alone does not explain
the remaining route latency. No matched populated baseline was captured.

## Podcast acceptance in progress

Dedicated note: `f7a01c83-ba29-4401-99a9-88f566ddc9e8`
(`Podcast — staging performance acceptance`).
The actual podcast was imported through the file input. Navigation to Home and
back preserved original-note ownership; the UI reached “Transcription requested”.
Playback started successfully with duration 310.543673 seconds. A reload followed.
No manual Summary was requested; automatic Summary and research are enabled on
the deployed version, as independently checked through Cloudflare version bindings.

- Recording/run: `99b09210-122c-4d6f-8c0a-f1d9a72b0418`; provider job:
  `337cc0b7-0e0b-4891-b219-04709ba33ef9`. Processing requested at 02:18:14.306,
  succeeded at 02:19:18.702 UTC (64.4 seconds).
- Automatic Summary job: `66ac18a2-7e3b-4cdc-9d19-35303c95ac13`;
  Summary `ebd9228d-d87d-4d34-882f-61366dd17412`, published 02:20:12.008 UTC.
  Its immutable evidence contains 109 source utterances. All 18 main Summary
  citations are literal substrings of the referenced evidence. A sale-condition
  source button started playback at 178.845 seconds, matching its source timestamp.
- Result and evidence fetches started concurrently; no Summary job-status polling
  was observed after terminal publication. Research admission polling was present.
- Semantic review: the mission/open-source sale conditions match the transcript.
  The training-data-center claim is supported by the full cited passage, but its
  displayed quote ends before the supporting sentence. Literal-citation validation
  alone does not establish complete semantic support. The transcript also renders
  the hardware price as `$14.99`; audio-ground-truth verification remains open.
- Six automatic entity-claim research investigations were admitted; two person
  identities and three person-dependent claims remained explicitly unresolved.
- First Ask turn `62e2201d-0bfd-4b9a-9a52-483ca3d9a943` accepted a question about
  sale conditions, showed provisional retrieval text, then failed publication:
  “The assistant reply exceeds its source dependency limit.” Current publication
  caps accumulated distinct sources at 100. No second paid Ask request was made.
- Logfire recorded `CONNECTION_CLOSED` during `assistant.inference-usage.record`
  at 02:23:03 UTC, trace `8424ee9655768dbded69f8dddb67d797`. Settlement recovery
  subsequently succeeded: all six observed model request IDs have successful
  usage-export spans by 02:23:41 UTC, including the failed request's retry at
  02:23:38.554. Direct SQL receipt-row comparison remains unavailable.
  A session read also failed with `CONNECTION_CLOSED`
  at 02:23:09 UTC, trace `7d20a6f9cd0c5e546a912cace5ede144`.
- One passage was assigned “Unknown speaker” through the UI, acknowledged, then
  undone. A fresh server read confirmed all three underlying utterance IDs retained
  their original unassigned identity with revision/attribution revision 2. The
  original Summary ID remained readable and correctly reported `stale`.
- The correction ran while automatic research was still active. All six research
  runs then terminated as failed. Cloudflare's investigation workflow for
  `af3fa397-4bc5-57a5-ac57-22e5deedb624` recorded “Research run was cancelled
  before model submission.” The live source check rejects a changed Summary source
  generation, including after Undo. This exercises stale-source protection, not
  successful research acceptance; repeating this check should let research settle
  before the correction. No research rerun was submitted.
- Source comparison against baseline `42a41b` confirms the Ask publication guard
  and retrieval implementation were unchanged; the original message schema also
  capped sources at 100. This is a pre-existing paging/publication contract
  mismatch exposed by the hosted journey. Smaller pages do not fix accumulated
  dependencies. A repair must preserve all read-dependency fences and reconcile
  persisted/public message bounds before another paid acceptance attempt.

Full podcast acceptance remains blocked on Ask publication, successful research
completion, audio-ground-truth review and direct usage receipt verification. The
independent upload/transcript/Summary/recovery results above remain valid.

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
