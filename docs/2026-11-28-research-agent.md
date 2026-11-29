# Research agent: native execution and acceptance

## Current status

### November 29 local report-output correction

Run `7ec4fb87-a7cb-5bcb-8869-eb5652cbbab9` reached the bounded correction
turn but its persisted stream finished with `finishReason: "length"`. The final
usage receipt reported 2,048 output tokens, exactly its pinned allowance. The
correction's incomplete JSON is not a report and must not be parsed or published.

The typed default in `src/config/research.ts` is now 8,192 output tokens (within
the existing validated maximum). This shared research default is materialized
before run policy pinning; existing persisted 2,048-token policies remain
unchanged. Full reports need room for the answer, per-question findings and exact
citation provenance. Input admission still reserves the pinned output allowance
against the context window. No monetary allowance or usage receipts are changed.

Native SDK regression coverage checks that correction inherits source text,
offsets and snapshot provenance, publishes a four-question cited candidate,
keeps research tools disabled, and sends `max_tokens: 8192` to the mocked Workers
AI boundary. This is supporting integration evidence, not real-provider semantic
acceptance; the failed local run requires a new run under the new policy.

### V3 deployed to staging; useful-answer acceptance blocked

The newly approved orchestration supersedes the V2-only design below for new
runs. Commit `6566c0de48676c19cb46a8a7011f9f67e6f8e5b6` passed CI
`46183817721` and was deployed to isolated staging as Worker version
`fbdbb3bd-ef31-40ca-92b1-a4bd16e74a32`. Production promotion remains unapproved.

```text
accepted Postgres run → ThinkWorkflow → Think investigation with batched tools
                                    → checkpointed typed candidate
                                    → atomic publication (bounded repair)
```

- `src/ai/research/agent/workflow.ts` owns durable investigation/publication stages.
- `agent/agent.ts`, `tools.ts`, and `instructions.ts` own native reasoning,
  bounded tool batches, and versioned instructions. `agent/runtime.ts` captures
  raw inference usage before settlement. `agent/legacy.ts` retains pinned V2.
- `src/server/research/worker.ts` exposes Worker-safe application operations;
  `operations.ts`, `evidence.ts`, and `tool-operations.ts` own their implementation.
- `src/db/research/runs.ts` enforces source count and UTF-8 byte capacity under
  the run lock and returns canonical source IDs.
- `src/ai/research/firecrawl/` implements bounded fresh Markdown retrieval.
  Ordinary scrape usage remains unknown: the documented
  `metadata.provider.creditsCost` applies only when a third-party provider route
  serves the request (replacing the base scrape cost). The ordinary scrape API
  exposes no documented per-request charge receipt or receipt lookup. Its
  reservation remains held; neither a fixed price nor account balance changes
  are recorded as observed per-request usage.

Supporting checks: all TypeScript projects and the staging build passed;
12 native/runtime contract tests and 31 isolated Node database/provider tests
passed. The combined Bun database invocation failed because shared fixture
teardown closed the connection between files; the isolated Node run passed.
Full-project lint and formatting also passed. The full Worker suite passed
(225 passed, two skipped). Cancellation handles the runtime's exact
`instance.not_found` marker without swallowing unrelated failures; completed
workflows with an unpublished running DB run are terminalized.
The native V3 Miniflare regression passed: evidence lookup, incomplete typed
answer, feedback correction, and lost publication acknowledgement produced three
model calls, two publication attempts with the same ID, and one committed report.
Its provider and application boundaries are mocked; production usage persistence
and hosted acceptance remain separate gates.
The broader DB suite exposed a Workers SDK eager-import regression and a
clock-dependent activity fixture. Both affected suites passed after fixing the
import boundary and making the fixture explicitly due. Deployment and hosted
acceptance remain distinct gates.

Hosted V3 evidence (November 28):

- Real magic-link authentication accepted run `19a566d2-0e95-5558-81ea-91f9483a54e5`.
  It published an honest **insufficient-evidence** report, which survived reload
  unchanged. This fails the required useful NASA comparison acceptance.
- All 11 source retrieval operations returned `unavailable`; each had a
  Firecrawl reservation, but the stored results omitted the underlying failure.
  No source snapshots were obtained. Diagnostics are being added before another
  full paid acceptance run.
- Local, budget-reserved calls using the application scrape adapter retrieved the
  Curiosity page with both 60-second and the exact 10-second staging timeout.
  These are provider diagnostics, not proof of hosted Worker retrieval.
- All ten research inference receipts settled ($0.016889 for this run).
  Cumulative assistant/research settled inference is $0.183285 with no inference
  holds. Ordinary scrape reservations remain held because actual usage is unknown.
- Logfire received staging research model-usage spans. Discovery, evidence reuse,
  cancellation/recovery, activity delivery, citations and useful-answer acceptance
  remain outstanding.

### Previously deployed V2 evidence

Deployed to isolated staging as `a27b9e0` through CI `46165903871`
(Worker version `9d86464a-f20c-4fed-99fd-06663151ccc4`).
Real-provider acceptance remains incomplete.
The approved November 28 replan replaces the fixed research pipeline for new
agent-version runs. Existing Workflow runs keep their pinned execution owner.

```text
Assistant / API → accepted Postgres run → per-run Think ResearchAgent
                                               ↕
                                  lookup / read / search / retrieve
                                               ↓
                                   findings → validated publication
                                               ↓
                                report + activity + operation receipt
```

## Owners and contracts

- `src/ai/research/agent/` owns the native Think tool loop and submission identity.
- `agent-services.ts` reads live authority and admits each model request.
- `agent-evidence.ts` connects scoped evidence tools to repositories and providers.
- `agent-runtime.ts` preserves raw inference usage across settlement failures.
- `src/contracts/research/agent.ts` defines the model-facing tools.
- `src/db/research/agent-operations.ts` fences external operations and retains
  uncertain outcomes. Completed receipt scans rotate unsuccessful settlement.
- `src/db/research/agent-publication.ts` atomically saves final findings, report,
  activity event and publication receipt.

The model chooses queries, source reads, follow-up investigation and conclusions.
Draft findings are revisable observations stored in operation receipts; they do
not lock the final question rows. Publication requires every admitted question to
be represented. An `answered` report requires cited supported findings and no gaps.
Exact excerpts are validated; this does not establish semantic correctness.

Source metadata preserves requested and final URLs. Bounded evidence pages expose
offsets and continuation. Supplied-source restrictions apply to saved evidence,
reads and citations as well as new retrieval. Historical eligibility currently
requires a known publication date at or before the requested `asOf`; unknown dates
are returned as gaps, not silently used as historical proof.

## Recovery and policy

Stable run IDs select both the DO instance and Think submission. Lost acceptance
responses inspect that submission rather than creating another investigation.
Uncertain paid operations cannot be reclaimed as fresh calls. Model usage has a
DO-local pending receipt before Postgres settlement; cancellation does not discard
late provider receipts.

A transient publication failure retains the exact proposed report for a local
publication retry without inference. Findings, completion event and receipt share
one transaction; a failed transaction cannot leave half a publication.

`researchRunPolicySchema` pins `executionVersion`, model/search/tool limits and
existing source/context limits. Missing execution version means `workflow-v1`;
`research-agent-v2` is an explicit admission choice. Activation uses
`RESEARCH_AGENT_ENABLED`. Production promotion is separate from staging delivery.

## Verification evidence

- Native Workerd/Think tests use a mocked Workers AI protocol: adaptive tool
  selection, exact submission inspection, cancellation, citation repair, and
  publication acknowledgement recovery. They are not live research acceptance.
- Isolated local Postgres checks cover receipt fencing, late settlement, rotating
  settlement scans, atomic publication rollback/replay and the real service path
  from draft findings to a cited final report.
- Provider adapters and tool validators have focused scope, pagination, temporal
  eligibility and citation checks.

## Remaining acceptance

`7ea0258` deployed through CI `46169700207`, Worker version
`ec18d593-318f-4356-a0b8-ecdcf7d674f1`. Hosted run
`02b8a76b-b8b2-5de2-bd3e-a8d3e09e1d9b` completed with a durable
insufficient-evidence publication receipt. Its authenticated browser reload
preserved the report exactly. The report explained failed retrieval, avoided
inventing mission facts, and distinguished unread pages from omitted details.
This verifies failure-report publication and reload, not a successful comparison.
NASA retrieval emitted `header_terminator_missing` on all four attempts.
Recorded spend is $0.119635 assistant plus $0.026321 research ($0.145956 total),
with no outstanding inference holds.

The acceptance runner's ambiguous `main` selector was corrected locally and a
read-only `--inspect-run` mode verified the saved report without new inference.

Source-only Cloudflare remote-preview controls reproduced the transport failure
without model or database bindings. The same NASA request succeeded using
hostname-based `connect()` with TLS enabled (HTTP 200, 368,282 wire bytes),
but the application's pinned-IP `startTls({ expectedServerHostname })` path
returned zero bytes. An intentionally mismatched hostname also returned zero
bytes and no HTTP response. `socket.opened` alone resolved for both names, so it
does not establish completed TLS hostname verification. These results isolate
the failing transport mode but do not justify replacing IP pinning with a
hostname re-resolution path. No application transport rule was weakened.
Firecrawl scrape fallback is designed but awaits agreement to share the existing
200-credit/$1 allowance between search and page retrieval.

The first hosted browser attempt dispatched a native run but failed before
research inference. Persisted Think logs identified strict scope parsing rejecting
the admission-only `requestId` and `inputTokenBound` fields. The service boundary
now explicitly selects run identity; its isolated Postgres regression exercises
real inference admission, budget reservation and rejection of repeated submission.
This correction deployed as `f3285f4` through CI `46167369863`, Worker version
`c50bf641-c6fc-43f3-8cca-29202eb4b5cd`. The repeated hosted browser journey
showed the task and executed eight real model steps, but failed without a report.
All five NASA retrieval attempts emitted `source_http_framing_invalid` in Logfire.
Two publication attempts were rejected because final reports require explained
`insufficient-evidence` findings rather than `failed` findings. The service hid
that validation message behind generic citation feedback. The local repair
preserves bounded validator feedback; eight native tests and two real Postgres
service tests pass, including repair and publication without retrieved evidence.
The new Postgres fixture initially requested unsupported discovery; correcting it
to a supplied but unretrieved URL made it match this failure scenario.
Safe framing diagnostics now expose the exact parser rejection branch; hosted
retrieval is still unresolved. This is not successful research acceptance. At this point settled
spend was $0.103064 assistant plus $0.014916 research, with no outstanding holds.

The originating conversation also hid the task because it additionally filtered
by the run's optional note association. The task list now uses conversation scope
alone; its browser regression covers a run without a note association.
At this failed attempt, recorded assistant spend was $0.091005, research spend
was zero and no inference holds remained.

Real hosted browser delegation, model-directed follow-up, verified claims and
citations, reload, evidence reuse, cancellation, notifications, traces and usage
must all be demonstrated. Prior hosted NASA retrieval failed at the HTTP-response
stage; local retrieval success does not resolve that hosted failure.

Firecrawl search uses the existing service-budget ledger. The application key is
installed in staging and authenticated against the read-only credit-usage endpoint
(99,244 credits remaining at setup). A 200-credit allowance is provisioned using
the reserved $1, conservatively valued at $0.005 per credit from the highest
published self-serve pay-as-you-go rate. Search costs 2 credits per ten results;
the existing per-operation reservation remains 7 credits. No credits were bought.
Staging discovery activation is configured locally, pending CI delivery.
Sources: https://www.firecrawl.dev/pricing and
https://docs.firecrawl.dev/features/search (checked November 28, 2026).
Firecrawl scrape retrieval is not implemented.
Direct retrieval is the current page adapter. New testing remains within the
user's existing $5 authorization, not an expanded allowance.
