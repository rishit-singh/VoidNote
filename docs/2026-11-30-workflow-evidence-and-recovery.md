# Workflow evidence and recovery

On November 30 a corrected staging recording with 178 passages contained 15,881
UTF-8 bytes of transcript text. The passage array alone serialized to 82,540
bytes, above Summary's 64,000-byte proof limit. No inference ran. Six preparation
attempts spent 310 seconds in backoff. A separate job reached publication with
17 valid passage IDs; one copied quote capitalized the second “you” in “You you
connect to it wirelessly.” The source substring check rejected the Key Moment.
Neither failed job emitted `summary.published`.

## Design decisions

Keep the canonical snapshot in private R2 and pin its checksum and source revision
in Postgres. The model needs ordered text, scoped evidence handles and speaker
context; it does not need correction lineage and duplicated UUIDs in every row.
The server resolves a handle to a literal bounded excerpt. Playback and research
consume the canonical public citation. A valid handle alone does not prove a
claim, speaker assignment or mentioned person's identity.

Prefer a single model call when the compact request fits. A multi-page reader
does not extend a model's window if every page remains in the same history.
Multi-call support requires bounded synthesis, complete coverage accounting and
one recoverable provider receipt per operation. A permanent capacity rejection
should show its stage, measured unit and limit without invoking the provider.

## Regression criteria

The named-speaker podcast exposed a separate failure after compact citations
shipped. Replaying the saved v11 tool output against its checksum-verified
snapshot reproduced all 12 rejected research candidates. Each was attributed
to George Hotz, but each also declared him as a required subject. The literal
name-in-quote check dropped his entry even though the speaker assignment was
confirmed. Coverage was incomplete and no research ran. Test personal claims,
entity claims and unresolved subjects independently: a company finding belongs
on the note and must not enter a speaker's personal memory.

The local Artemis I investigation correctly distinguished the August 29 launch
target from the November 16 liftoff, but both drafts failed publication. One
195-character caption appeared twice inside the same 2,000-character evidence
read. A page ID plus verbatim quote could not select the occurrence. Replay
both occurrences against the saved source: each selection must yield its own
exact UTF-16 range. Repeated reads must not change the result. Never choose
the first global match or accept text omitted from the model's evidence.

The saved staging Rogan interview-style Workflow
`1f871670-d153-5315-93b5-1c26bbafb1ca` reproduced this rejection category:
both initial and corrected publication steps returned `published: false` with
`ambiguous-excerpt-offset`. Cloudflare recorded the step calls as successful
because they returned normally; that does not establish report publication.
Expected rejection diagnostics must retain the safe validation reason, not
only the enclosing call's success.

The two independent completed Rogan runs retained their results. Their
`research-memory-v1` deliveries completed on the first attempt, and staging
contains five active source-supported memories with research-finding provenance
on the correct person (three from the UFO-record run, two from the professional
profile run). This establishes persisted ingestion, not browser presentation,
new-chat recall quality, or the truth of every finding.

## Research repair implementation checkpoint

`agent/workflow.ts` now carries the checkpointed rejected candidate into the
single correction turn explicitly. Think's saved history omits structured
final-answer arguments, so history alone cannot preserve valid sibling findings.
`agent/citation-references.ts` supplies the exact issued passages referenced by
that candidate; an unknown ref also includes deterministic already-issued
alternatives. No new source fetch is authorized by correction.

`agent/context.ts` bounds the complete serialized request, including repair
data, before model admission. Irreducible overflow uses a stable capacity code
recognized by both Workflow failure handling and terminal reconciliation;
legacy capacity messages remain recognized for existing work. Publication
diagnostics record bounded rejection categories, including citation validation
reasons, rather than candidate content.

Local evidence: 40 focused Worker tests passed before the final unknown-ref
addition; the affected native Workflow/reference suites then passed 11 tests.
Terminal-dispatch checks passed after adding capacity-code privacy coverage.
Seventeen tool tests and five real Postgres publication/receipt tests passed,
using a newly created isolated test database that was removed afterward.
Full `bun run typecheck`, focused lint and changed-file formatting passed.
Independent review closed its unknown-ref finding with no remaining blocker.

The initial build blocker was disk space. Authorized cleanup of Homebrew
download archives and npm's package cache recovered about 2.3 GB, leaving 2.6 GB
free. Local artifacts and application data were preserved. Build/delivery gates
subsequently passed locally: staging Worker build and packaging dry run, full
format/lint, and all 756 DB tests across 83 files plus 54 auth tests. Full types
had already passed on the same runtime code.

The full Worker suite passed 300 tests and exposed one existing stream-test
startup race: an allowed empty initial snapshot could precede the asserted text.
The test now accepts that exact optional frame while retaining exact text and
post-revocation closure assertions; all 10 affected output tests passed afterward.
The database-socket test was separately enabled with an isolated Postgres URL
and passed all five checks. The explicit pinned-TLS observation skip remains.
No production chat behavior changed.

Hosted delivery and acceptance remain separate from these local checks.
Complete the authorized staging journey before claiming product acceptance.
Chat acknowledgement and transport work remain subsequent slices.

## Live staging findings and performance follow-up

The citation-repair candidate shipped as `872a03e` through staging workflow
`46545113664`, Cloudflare version `3b715499-7a9d-45b5-be91-b2eae6dd9884`.
The one authorized saved Lex/George regeneration succeeded after browser
disconnect and retained nine citation controls on reload. Its twelve automatic
research runs are terminal: two answered, one partial, two insufficient-evidence,
and seven failed. Completed/insufficient-evidence is a saved report quality, not
an execution failure. Warning-callout presentation is deferred to the UI phase.

Six runs failed during database access. The seventh, person-linked run
`62328940-50aa-5ff6-a996-6a35a2f6cf20`, also encountered a database transport error:
`retrieve_sources` returned `CONNECTION_CLOSED`, leaving no issued passages.
Its initial and corrected candidates used a search-result URL as a passage ref.
Saved Workflow outputs and the model trace establish that the citation rejection
was correct; this is not evidence that valid issued excerpts are being rejected.
No retry, repin or replacement research was submitted while diagnosing it.

An Ask turn in trace `70eda15ed746046e5e5f3a63d6ee0f96` failed during its
conversation-summary read (20.128 seconds). Its first terminal persistence
attempt also failed (12.6 seconds); the saved SQL turn subsequently became failed.
During automatic research, API mean/p95 latency rose from 1.201/3.034 seconds to
4.9/19.7 seconds. Pool contention is supported by the timing and configuration,
but a specific cause of every closed connection has not been established.

Staging Hyperdrive's origin connection limit was raised from 5 to 15 on
December 1 at approximately 01:18 UTC. The preceding database snapshot showed
29 connections out of 60, three reserved slots, no idle transactions and no
lock waiters. This is a soft pool limit, not an application concurrency guarantee.
Caching remains disabled for authorized database reads.

A bounded authenticated probe (six concurrent read routes, two rounds, no model
calls) measured 3.834 seconds mean before the capacity change and 2.058 seconds
afterward. Maximum latency fell from 7.974 to 5.833 seconds. This small sequential
sample is diagnostic evidence, not a controlled load benchmark; research listing
still took roughly 5–6 seconds before the query changes were deployed.

The follow-up implementation targets the existing owners:

- `db/research/runs.ts`: batch full list projections and add compact tool
  list/status reads. Twenty-run full history uses four data queries rather than
  sixty-one (authorization and transaction commands are additional).
- `db/conversation-summaries/repository.ts`: one live-authorized context-summary
  read; public reads select summary fields rather than immutable input messages
  and private execution policy.
- `db/connection.ts`: shared request/step-scoped lifecycle and bounded query-count,
  first-dispatch/work/close telemetry. First dispatch includes caller preparation
  and connection setup; it is not an exact pool-wait measurement.
- Activity and research queries: stop historical inbox/terminal-run polling and
  coalesce a research completion batch into one shared list invalidation.
- Assistant history and output: receipt-backed continuity and native incremental
  streaming are being integrated; their acceptance must be recorded separately.

Supporting checks so far: 13 research repository tests on isolated PostgreSQL 17,
22 conversation-summary/query-invalidation checks, and 20 Worker telemetry and
real database-socket checks passed. The independent read-efficiency review found
no blocker; its duplicated detail projection was consolidated. These results do
not establish deployed streaming, fresh research success, or new personal memory.

## Remaining product acceptance

### Staging integration checkpoint

`a1b49ed` preserved the unfinished performance/streaming work on the feature
branch; it was not deployed. Its local checks found 757 passing database tests
and one failing query test, 307 passing Worker tests and four failures, plus
TypeScript, lint and formatting failures. Auth passed 54 tests.

The delivery repair keeps Postgres turn acceptance unchanged. New admissions pin
`historyVersion: "receipts-v1"`; historical policies retain their text-only
projection. Receipt discovery uses newest-first operation IDs from the full
bounded history before summary filtering, and its added model context is capped
at 16 KiB. Historical acceptance, observed lifecycle status and current source
validity remain distinct. Accepted operations missing from published message tools
still require an authorized work lookup; this does not establish complete receipt
discovery after failed reply publication.

Thread output now selects the latest turn by accepted user-message sequence,
matching history, rather than by wall-clock time and UUID. A database regression
puts an older turn's timestamp in the future and checks the newer queued turn,
then verifies revoked membership denies both thread and saved-message output.
SQLSTATE diagnostics now retain digit-first codes without logging messages.

Independent review found and closed reset/ACK races, reset flooding, retryable
observer-close classification, terminal message ordering, loss of persisted
failure explanations, and unbounded terminal-only client records. Reset recovery
cannot erase outstanding ACK accounting; exhausted observers reconnect on code
1013, while authorization failures remain terminal. Browser identity replacement
synchronously disposes outgoing sockets and timers.

Local delivery evidence: full typecheck, lint, formatting, staging Worker build
and dry-run packaging passed. The full database suite passed 767 tests and the
full Worker suite passed 323 with one intentionally skipped hostname-verification
probe; subsequent review fixes passed their affected client/server regressions.
Auth passed 54. Fourteen mocked browser tests passed against the built staging
Worker preview (ten Ask recovery/streaming tests and four layout tests). The layout
fixture was updated to recognize the read-only thread-lease POST.

Code review cleared the integrated slice. Send-triggered history invalidation,
browser research DTO compaction, and receipt discovery after failed reply
publication remain explicit follow-ups. Hosted deployment and real-provider
streaming acceptance are separate from these supporting checks.

### December 1 staging delivery and hosted failure

Staging workflow [46569877714](https://github.com/rishit-singh/VoidNote/actions/runs/46569877714)
deployed `dc18a17f615d9b9bb530c9521ca73f967e3d4721` as Cloudflare version
`1c587a52-120c-4155-af07-e5d8e6d69257`; all delivery gates and the health smoke
passed. The authenticated research-list diagnostic improved from roughly 5.7
seconds to 1.2 seconds. This small sample is not a controlled load test.

The two-turn hosted check stopped after its first submitted turn:
`131fb1f3-fda5-40f5-8e9d-29ca2c0c6a74`, in thread
`160963bb-7880-40b4-b411-a46474317b0c`. The thread-output lease endpoint repeatedly
returned `INTERNAL_SERVER_ERROR` with a `TypeError` cause. No output socket opened,
so disconnect/replay and live streaming acceptance failed. The second authorized
turn was not submitted; the checkpoint prohibits repeating the first command.

Read-only SQL confirmed that the first turn succeeded, with one user message and
one assistant message in sequence, zero tools, and the new `receipts-v1` history
pin. Model request `0d205d56-b0bf-5c4c-901a-c02da3eba863` settled 12,657 input and
175 output tokens. Trace `0133080e92583d10d8f95e15bf601403` contains successful
preparation, inference usage and SQL publication. This establishes saved output
and accounting, not working provisional transport or follow-up recall.

Cloudflare invocation records identified deployment propagation skew: the HTTP
endpoint ran version `1c587a52-120c-4155-af07-e5d8e6d69257`, while its
`createThreadOutputLease` RPCs ran the previous DO version
`3b715499-7a9d-45b5-be91-b2eae6dd9884`, which lacked that method. Cloudflare
[documents cross-version calls during propagation](https://developers.cloudflare.com/durable-objects/platform/known-issues/#code-updates)
and [deferred DO code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/).
An unchanged read-only retry at 04:05 UTC received leases, native output and
terminal replay after disconnect. Subsequent invocation records confirmed the DO
was on the new version. This bounds observed recovery; it does not establish that
propagation lasted until 04:05. No application patch or redeployment was needed.

The remaining authorized follow-up, `e4ba4ec4-e13e-49d4-81d1-d0d164372dc1`,
then passed hosted acceptance: correct marker recall, visible provisional text,
live disconnect followed by replay, one saved assistant reply, zero tools, and
reload persistence. The established socket served the next turn; only the
deliberately injected disconnect required replacement before reload. The two-turn
allowance is exhausted. No Summary generation or research dispatch was repeated.
The follow-up took 17,606 ms from Send to visible text and 23,221 ms to the
saved-output check, so responsiveness remains incomplete.

Follow-up request `609c895e-0c83-5136-beef-e4fb903831e5` settled 12,888 input and
23 output tokens. Trace `1cddf63bb310e432c44b65107dc97c2d` records model usage and
successful publication. These checks establish bounded chat streaming/recovery
and conversational recall, not the outstanding research-to-profile/memory flow.

`tests/worker/assistant-composition.test.ts` adds a provider-disabled regression
through the actual exported Assistant class, production SQL services and server
lease helper, covering cold/active state, socket upgrade and terminal delivery.
It passes against disposable Postgres with Node 24; the integrated Worker suite
passes 328 tests with one intentional skip. Full typecheck, lint and formatting
also pass. After deployments that add
DO RPC methods, use authenticated read-only lease/socket acceptance before model
checks; HTTP health alone does not establish that the DO code has converged.

### Cross-plan audit: release gate still open

This audit checkpoint is superseded for the three browser failures and the
startup/read-efficiency implementation by
[the December 1 batch evidence](2026-12-01-demo-read-efficiency.md).
Research semantic/uncertain-operation and production-promotion boundaries remain
open as described below.

The later full PR browser run
[46573955472](https://github.com/rishit-singh/VoidNote/actions/runs/46573955472)
on `26bea1201fc635a3b3165b2be4cb3dccef900899` reports 231 passed, three failed,
one skipped. The failures are Activity scope-switch reconnection
(`tests/e2e/activity.spec.ts:184`), saved research during refresh failure
(`tests/e2e/research-runs.spec.ts:139`), and the thread-research fixture rejecting
`assistant.outputThreadLease` (`tests/e2e/research-runs.spec.ts:187`). The latter
fixture does not recognize the added endpoint; the other failures require local
diagnosis before classifying implementation versus fixture issues. Keep their
valid recovery/identity assertions. Hosted chat acceptance above does not close
this separate full-browser release gate.

Read-only staging SQL during the plan reconciliation still finds twelve
Lex/George runs: two answered, one partial, two insufficient-evidence reports
and seven execution failures. Three model operations remain submitted and two
tool operations uncertain, all without usage settlement in their operation rows.
Do not replace these uncertain operations or treat completed insufficient-evidence
reports as execution failures.

Production remains version `b718f5eb-afe5-4dd5-ac2c-5f81b08175e0`, deployed from
`96bafc4987a1741dfcf77d3567df8f05c012c9cc` by run `45323703310`. The newer main
run `46219744589` failed its browser gate and skipped deployment. Staging success
and current branch code therefore do not imply production delivery.

- Exercise corrected-generation admission, a source change before inference,
  and a source change during inference. Check receipts as well as job status.
- Resolve excerpts for core claims, action witnesses, Key Moments and optional
  research; preserve valid siblings and never infer identity from a speaker.
- Separate time to first Workflow acceptance from retry sleep and model wait.
  A reconciliation timestamp is not proof of when the Workflow first started.
- Confirm real citation playback and a sourced finding on the mentioned
  non-speaker's profile after disconnect. A persisted run or mock is not proof
  of either user-visible outcome.
