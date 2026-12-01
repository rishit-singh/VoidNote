# Summary-origin research admission

Implementation slice, November 29. Integration, migrations and hosted/provider
acceptance remain separate gates.

## Flow and owners

```text
summary-v9 → concise analysis + cited research manifest
  → analysis.publish transaction: saved Summary + manifest + summary.published
  → automatic-research-v1: frozen assignment ledger → researchRuns.request
  → existing research dispatch reconciler/Workflow
  → research.completed → research-memory-v1 → existing memory lifecycle
```

- `src/contracts/analysis/research-targets.ts` owns extraction and status DTOs.
- `src/ai/summary/{draft,output,instructions,service}.ts` implement v9. V1–V8
  prompt/model contracts stay frozen. The public saved analysis shape is unchanged.
- `note_summaries.research_targets` is nullable; historical rows are not backfilled.
  Extraction coverage/gaps are explicit and independent of the short prose budget.
- `src/db/research/summary-admission.ts` persists all people/claims, including
  unresolved identities and people without checkable claims. It creates no generic
  biography jobs and does not create or merge contacts.
- Resolved claims group by canonical primary person, eight per assignment. Every
  overflow batch has its own deterministic command ID. Secondary subjects and all
  claim keys remain on assignment rows; findings stay in canonical research runs.
- `src/db/summary-research-schema.ts` is an admission ledger, not a findings store.
  Workspace + Summary ID + target key uniquely identifies each row. Exact request,
  policy and command ID are saved before calling research admission.
  Canonical run receipt and ledger acknowledgement then commit together using
  the research repository's transaction-aware entry point; a rejected concurrent
  delivery cannot overwrite an admitted outcome.
- `src/events/runtime.ts` runs no model, search or scrape. Existing delivery leases
  retry unexpected failures. `RESEARCH_AUTO_ENABLED` defaults disabled in deployment
  configuration; admission also requires configured research, the agent execution
  path and discovery. Disabled work is visible as blocked, not silently discarded.
- Explicit re-admission/resolution UI is not implemented by this slice. A completed
  event does not automatically reopen blocked/unresolved targets when settings change.
  Regeneration creates new immutable Summary/run identities; no historical sweep.

## Shared integration contracts

`summaryOrigin: { summaryId, snapshotId, targetKeys }` must participate in research
request semantic identity. Commands from regenerated summaries cannot coalesce
with older reports just because their questions match.

`isSummaryResearchSourceCurrent(tx, principal, workspaceId, origin)` in
`src/db/analysis/repository.ts` checks membership, note/transcript availability,
latest Summary identity, snapshot, source generation, note/profile revisions and
claim-key membership. Run admission and publication must call it in their own
transaction, acquiring Summary source locks before research/person mutation locks.
It returns false only for classified unavailable/stale sources; database errors
propagate. Historical reports are not relabelled current.

`loadSummaryResearchContext(env, principal, workspaceId, summaryId)` returns the
exact saved Summary, validated content-addressed context, manifest and original
passage/evidence IDs. It does not synthesize a new transcript/summary projection.

`readSummaryResearchStatus(db, principal, workspaceId, summaryId)` is the authorized
UI/API projection. It includes manifest names/statements/citations and visible
target statuses, reasons, primary/secondary subject IDs, and canonical run links,
without exposing frozen requests or spending policy. `summaries.researchStatus`
in `src/server/trpc/router.ts` exposes this projection. Generated query options
in `src/queries/summaries.ts` scope it by workspace and immutable Summary ID and
poll only while admission is pending (including the publication-to-ledger gap).
`src/components/summary/SummaryResearchStatus.tsx` is embedded in the existing
Summary panel: names/profile links, unresolved and blocked outcomes, canonical run
links, incomplete coverage, historical-source warnings and regeneration guidance
are visible without claiming accepted research is verified or completed.
Historical summaries remain readable while their note/transcript scope is available.

`research-memory-v1` subscribes only to canonical `research.completed` events with
a run ID. It invokes `createResearchMemoryOperations().rememberPublishedRun()`;
legacy batch-only events do not subscribe. Deleted/revoked scopes are classified,
unexpected failures remain retryable, and authored profile fields are untouched.

## Verification and integration checklist

Focused deterministic checks cover historical contracts, v9 exact Summary reuse,
fabricated evidence/identity rejection, incomplete coverage, unresolved subjects,
eight-plus-two overflow, secondary subject retention and deterministic command IDs.
All 21 focused checks passed. Focused ESLint and
`tsc --project tsconfig.db-tests.json --noEmit` passed. The swallowed-error audit
reported no candidates in this slice's changed implementation files.
Three additional static-render/polling checks pass with
`bun test tests/ui/summary-research-status.test.mjs`; these are supporting UI
evidence, not built-Worker/browser acceptance.
The analysis repository suite also includes publication/event atomicity, admission
replay, exact origin retention and a stale-note fence regression; it requires the
new generated migration and an isolated test database. Main's integration report
records 26/26 SQL analysis checks passing, including these regressions. This agent
did not run migrations or that SQL suite. Application TypeScript and focused
route/query/component ESLint now pass after the shared public exports were added.

Integration includes migration `0026_summary_research_admission`, repository
exports, source-currentness fences in admission/publication, and the
`summaries.researchStatus` route/query/summary panel. Isolated-test teardown removes
the ledger before its referenced tables. The migration was applied locally; no
hosted migration is claimed here.

Profile admission preserves eight keyed facts and their question mapping.
Independent publication review added exact receipt reconciliation before
source-currentness/freshness checks and bounded oversized-report correction
feedback before persistence. Their isolated PostgreSQL regressions passed.

The agent receives the exact saved Summary and selected cited claims from its
validated immutable snapshot. New profile requests use the investigation agent;
historical batches remain readable. Secondary-subject profile projections filter
findings by claim membership; the full canonical report stays available.
Assistant `contacts_get` exposes bounded `researchFacts` previews.

Research memory reuses existing actor-scoped records and receipts. Direct-evidence
findings retain publication/snapshot digests and per-fact expiry; deductions stay
research-only. Obsolete deliveries are explicitly classified and acknowledged.
Provenance expansion uses the shared dependency budget and transaction-local
validation caches. The final isolated memory suite passed 11 checks.

Real-provider browser acceptance and hosted delivery remain separate gates.

### Local integrated acceptance — first attempt

The built Worker ran with real authentication, Workers AI and Firecrawl. The
clearly labelled Ada Lovelace fixture used a seeded transcript and unrelated
copied audio; this was not capture/transcription or citation-playback acceptance.
Note `2f272c63-e366-5923-b3ca-08e02b373ee5` published Summary
`5eb6a15f-92eb-492c-af6a-99c85eb528c0` and automatically admitted research.

- Ada's birth-date claim reached her profile as background research, separately
  from unchanged authored fields. A second claim remained unresolved because it
  also named Charles Babbage, who had no pinned profile. Chris remained unresolved.
- Extraction incorrectly included fixture metadata as a checkable claim. Its run
  `4cea6a4a-7fa5-5833-ab9d-78d889c24351` correctly returned insufficient evidence,
  but this unnecessary admission is an extraction-quality failure.
- Ada run `1723e242-c5ce-59e9-ab78-6e393bd0d47a` retrieved Bodleian Libraries and
  Britannica evidence. Initial publication rejected an inexact excerpt; correction
  was rejected because an `answered` report retained gaps. The Workflow errored;
  the profile temporarily kept showing research in progress until dispatch
  reconciliation persisted `failed`. No supported finding or memory publication
  is claimed for this run.
- All five Ada model operations settled recorded usage (30,884 input / 1,567
  output tokens). This does not establish authoritative Firecrawl-unit settlement.
- An earlier summary attempt was cancelled; another was interrupted by local
  hot reload and retained its uncertain outcome. No automatic model retry was
  used to conceal that interruption.

The integrated Worker build, full typecheck, formatting check and all six
`tests/e2e/research.spec.ts` Chromium tests passed. Those browser tests mock the
backend and supplement, rather than replace, the failed real-provider journey.
Full ESLint found three export-order errors, fixed by focused autofix; its first
attempt exhausted Node's default heap, and the diagnostic run used Node 24 with
an 8 GiB heap. Review and acceptance fixes remain in progress; no hosted delivery
or completed summary-to-profile-to-memory acceptance is claimed.

### Acceptance corrections

The public tRPC request now rejects supplied `summaryOrigin`; the internal
assignment ledger owns that provenance. Extraction requires a unique matching
snapshot display name and a literal cited name anchor for a resolved person ID.
This prevents swapped in-snapshot IDs without inventing aliases or claiming
semantic identity proof. V9 guidance excludes session metadata and mere mentions
from checkable claims. Missing targets inherit an obsolete coverage outcome in
the Summary panel. Thirteen focused extraction/prompt/UI checks and 28 tRPC checks
passed for these corrections.

The investigation Workflow now checkpoints durable failure acknowledgement
before rethrowing terminal errors; only persistence retries there. The existing
dispatcher remains the recovery fallback. Correction instructions explicitly
preserve genuine gaps and require exact citations and consistent report quality.
Five native Workflow regressions and 14 dispatch/citation checks passed, including
lost failure acknowledgement replay. These are supporting checks; the corrected
real-provider journey still needs to run.

Secondary-subject memory now derives each finding's subjects through its pinned
question/fact key, immutable Summary claim, and admitted ledger row. Each subject
uses the existing memory lifecycle; primary receipt IDs remain compatible and
secondary IDs are subject-qualified. Remember, revision and recall validate the
same subject provenance. Fourteen isolated memory SQL checks passed, including
secondary attribution, replay, tampering, invalidation and revision fences.

### Local integrated acceptance — corrected run

Summary `260e47b4-d1a1-46ab-8cf7-631cba3393b9` automatically admitted run
`165298d6-ad68-55ca-af09-6a05c8116698`. It completed with an answered report:
Ada's birth date is supported by exact Britannica and Bodleian Libraries excerpts.
Chrome verified the finding and both citation links on Ada's profile after a full
page navigation; opening the Bodleian citation confirmed the quoted birth date.
Authored profile fields remained unchanged. The completion toast said “Research
ready.” A local scheduled-handler invocation delivered the completion event and
created active source-supported memory `aba51af1-6720-594d-83bf-d6eccc385d4b`.

Ask then successfully reused that memory and saved research, distinguished them
from the synthetic transcript, and exposed both external sources. Its five visible
tool activities were contact search, memory recall, research lookup, contact read,
and research get; no new research was requested. The investigation recorded four
settled model operations totaling 25,353 input / 871 output tokens.

The corrected extraction omitted fixture metadata and Chris's mere mention from
claims. Charles Babbage and Chris stayed unresolved. Extraction also inferred a
separate Babbage/Analytical Engine claim from the possessive wording; it remained
blocked, and is a remaining extraction-precision limitation, not verified speech.
The second Ada claim remains blocked by its unresolved secondary subject.
Secondary-subject publication has isolated SQL coverage, not live-provider
acceptance in this fixture.

The corrected integrated build, zero-warning full ESLint and formatting passed.
This establishes the local seeded-transcript → summary → admitted birth-date
research → profile → persisted memory → Ask reuse path. It does not establish
capture/transcription, hosted telemetry, hosted delivery, exhaustive extraction,
identity-resolution UI, or authoritative settlement of Firecrawl units.

### Staging delivery

Commit `30759eccd8cdbeb3082ba5b3dfc072169f1e0d47` was pushed to PR #18.
Staging run `46300475918` stopped at lint with Node's 4 GiB heap exhausted;
migration and deployment did not run. The lint command now explicitly allows a
6 GiB heap for its seven TypeScript programs, retaining all existing lint rules.
Staging run [46305258217](https://github.com/rishit-singh/VoidNote/actions/runs/46305258217)
subsequently deployed `293249f` and passed health checks. Connected tracing
followed at `27caac3`. Automatic research was disabled in that deployment.

### Failed publication replay — November 30 UTC

For staging job `898b5a71-c602-4824-9ab3-67ae2492fb03`, the final-answer tool
returned a six-claim draft. Offline replay used the original R2 context, checked
against the SHA-256 in the workflow's pinned reference, and the original
128,000-byte output limit. The core summary passed. V9 rejected profile links
without a cited name anchor; V10 produced the summary with incomplete research
and no admissible research groups. No inference was repeated or hosted job
modified. This diagnoses this job, not every failed publication.
