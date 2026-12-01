# Failure observability sweep

Implementation branch: `fix/failure-observability`, based on `8d7a8ef`.
This change adds diagnostics; it does not establish hosted workflow acceptance.

## Ownership and contract

```text
failure → owning handler → bounded diagnostic
                       → existing retry / fallback / terminal receipt
```

`src/telemetry/diagnostics.ts` owns browser/Worker-safe local reporting. Callers
provide a stable operation, outcome, safe scope IDs and stage; error messages,
stacks, request bodies and provider payloads are excluded. Telemetry failure must
not change the application result or repeat inference.
These diagnostics are structured console records (browser console or Worker
logs), not a new browser collector or an assertion of Logfire ingestion. Existing
explicit spans continue through the current exporters.

- Research: Firecrawl request/body/parse stages, discovery, pipeline conversions
  and durable runtime recovery.
- Dispatch: summary/research startup, cancellation cleanup, automatic-summary
  admission, event delivery and scheduled/queue boundaries.
- Server: best-effort wakeups, connector receipts and unexpected HTTP/tRPC errors.
- Browser: query invalidation, capture, playback, local persistence and recovery.
- Recording: batch rejection, uncertain submission, provider observation and
  terminal workflow handling.
- Export: direct summary/execution collector rejection and transport failure.

The existing diagnostic outcome vocabulary is `failed`, `retry`, `deferred` and
`skipped`. A skipped admission is not a successful model execution. Durable
acknowledgements, operation IDs and uncertain-submission behavior remain the
authority for recovery.

## Review boundaries

`bun scripts/audit-swallowed-errors.ts` enumerates syntactic review candidates.
It is not a semantic gate. Parser validation, rejected candidate URLs, stream
cancellation and serialized promise tails may legitimately consume failures;
review their returned operation and outer handler before adding another report.

The six implementation slices use the same reporter. Integration review also
checks that retry persistence failures still reach the queue owner, that scope
IDs match their actual contracts, and that wrapped tRPC internal failures remain
observable.

## Acceptance and delivery

Focused research pipeline/provider/discovery tests passed (47 tests), and summary
dispatch tests passed (4 tests). These use controlled providers, not hosted
acceptance. Additional focused checks passed: 31 tRPC/offline-provider tests,
7 assistant-output tests and 21 telemetry tests. Final integration reran the
Firecrawl adapter, summary dispatch and bounded-diagnostic suites: 17/17 passed.
All TypeScript projects passed after correcting shared scope typing and one test
callback annotation. Repository formatting passed.
Repository ESLint passed with zero warnings.

The broader Worker test run encountered `SQLITE_IOERR_SHMSIZE` and
`No space left on device`; the filesystem had approximately 224 MiB available
when inspected. That run failed. The Worker build compiled the Next.js bundle,
but was stopped during TypeScript checking after the disk exhaustion was
identified; it is not a completed build. Only this worktree's newly generated
`.next/cache` was removed to recover some space.

Supporting local checks and live acceptance are separate. The synthetic
execution-export script was attempted with the existing repository environment
files; it stopped before sending because `LOGFIRE_TOKEN` and/or
`LOGFIRE_BASE_URL` were unavailable. Collector delivery and ingestion therefore
remain unverified for these changes.

The initial sweep made no deployment, commit, push or paid provider invocation.
On November 29, staging delivery and live acceptance were authorized. Staging
now selects the previously exercised DeepSeek model and enables automatic
summaries. Fresh transcript events are required: deliveries completed while
automatic summaries were disabled are not replayed merely by enabling the flag.

The reported hosted Firecrawl retrieval failures and automatic summary/research
reliability still require deployed evidence. Browser/layout and CI redesign
belong to the separate workflow. Production remains unchanged.

### Staging delivery — November 29

- PR: https://github.com/rishit-singh/VoidNote/pull/18
- Commit: `c11f9bf3ed8158f29d34a1f3ee7ec65c96abf27f`
- Cloudflare version: `3534b841-2df8-469c-891d-79f0696abf04`
- CI: https://github.com/rishit-singh/VoidNote/actions/runs/46240301803
- Formatting, lint, all type projects, Worker tests, isolated database tests,
  auth tests, staging build/packaging, migrations and deployed health passed.
- Deployed settings confirm automatic summaries enabled with the selected model.
- Hosted Logfire credentials are configured as Worker secrets. Existing staging
  spans are visible in Logfire; the earlier missing local credentials do not
  establish a hosted export failure.
- Authenticated browser preflight passed. Live summary/research acceptance is
  in progress and is separate from the successful deployment.

### First live cases and targeted correction

- Automatic summary: note `34e71ebe-1c23-429d-b48e-f26983dbb816`, transcription
  `04579027-f7c8-432a-bf0b-3832dd7adb9a`, job
  `a3a7b6db-0fec-4c84-9bdd-9161664dc883`. Real uploaded speech was transcribed;
  `transcript.ready` admitted the summary in one completed delivery, without
  a manual summary request. The saved summary correctly retained Friday's review,
  Maya's budget task, Alex's Thursday feedback task and the security-review
  dependency. Citation playback and saved-summary reload passed. Usage settled:
  3,051 input tokens and 886 output tokens.
- The first harness citation assertion ran before evidence loading completed.
  Waiting for the actual citation control and reopening the same saved note
  passed; no extra inference was submitted.
- Research `27534956-e5cf-5cc6-a071-23c52ecdfcad` reproduced failed retrieval.
  Hosted logs identify `TypeError` at the Firecrawl request stage.
  All three Firecrawl request paths used `redirect: "error"`, which
  [Workers explicitly does not support](https://developers.cloudflare.com/workers/runtime-apis/request/).
  The corrected requests use `manual`; existing non-success checks reject
  redirects rather than forwarding credentials. A real workerd regression test
  covers outbound success and redirect rejection, unlike the earlier mocked
  fetch tests.

### November 29 — follow-up browser/configuration sweep (in progress)

- Staging commit `a624246ac8cdf79c8afe9745991a95bbaa42fa04` deployed successfully
  as Cloudflare version `cb51f1d4-d824-4cae-b6cf-981f1df6b125` in
  [run 46241336055](https://github.com/rishit-singh/VoidNote/actions/runs/46241336055).
- Research `df3aa8c1-b3fe-565a-b838-a429acec00a6` retrieved both NASA pages
  successfully, then failed with the actual Workflow error
  `ThinkPromptError: Research model context exceeds its pinned limit.`
  Its direct note association was null despite its originating assistant thread
  retaining note `6a3b0487-03a6-46ad-a753-fe7f47893858`.
- Chrome-driven local run `cd3554df-fc43-5180-ad01-3ee36dd32c87` was accepted
  through Ask on note `998e712b-5445-46bf-afc3-032674076b87`. Assistant inference,
  background execution, direct note association and reload persistence worked.
  The run used legacy `workflow-v1` and failed with `invalid_synthesis`; no report
  was published. This was not successful research acceptance.
- Local preview configuration lacked Firecrawl credentials and retained the
  legacy runtime. The private local configuration now selects the current
  research runtime and existing authorized provider credentials; a restart is
  required to establish the effective bindings.
- A fresh isolated Chrome email-login test found local Supabase Auth still
  pointing at an obsolete HTTPS tunnel while the app used `localhost:8787`.
  Recreating the local stack configuration with `dev:stop` and `dev:setup`
  retained database records and corrected the redirect. A new Mailpit link
  reached `/auth/callback`, and `/api/workspace.session` returned 200 with an
  authenticated workspace. This does not establish the user's OAuth 503 cause.
- Local startup now checks the auth origin/callback, validates enabled model
  selections, and prints credential-free inference/provider configuration.
  The missing README-linked local-development guide has been added.
- Context handling, note fallback and bounded failure classification fixes are
  under integration. Focused checks do not replace the pending live research
  rerun. Automatic transcript-triggered research is not an implemented subscriber.
- The installed Wrangler version filters `.dev.vars` keys when `secrets.required`
  is configured. Firecrawl was still absent from effective bindings until its
  optional development variable was declared. The preview now lists the binding.
- Chrome regeneration on existing fixture note
  `c0ffee00-0001-4000-8000-000000000003` produced successful summary job
  `ec8b8425-5ceb-44b4-90da-fdde6212cf05`, with settled usage of 3,592 input and
  1,042 output tokens. Reload retained the summary and 15 source controls. Its
  content preserved the rejected public launch, conditional private pilot and
  access-check commitment without inventing a promised fix. Local audio was
  unavailable, so source playback did not pass.
- That summary's `summary.published` event remained pending for `activity-v1`.
  Local preview exposes scheduled execution but does not automatically run cron.
  After restarting with the minute-based local scheduler, that delivery became
  `completed` and Chrome Activity displayed “Summary ready” linking to the note.
  Startup-script lint and tools TypeScript passed.
- The historical fixture summary's evidence 500 is a missing R2 snapshot:
  job `c0ffee00-0001-4000-8000-000000000901` retains its database reference, but
  the active local R2 index has no corresponding object. The regenerated job's
  3,091-byte snapshot is present and evidence reads return 200. This is a local
  database/artifact mismatch, not evidence-schema validation failure; historical
  citations require the original snapshot to be recovered.
- Both the original fixture snapshot and “Elon Meeting” audio were located in
  the `VoidNote-agents` worktree with hashes matching database references and
  restored through local R2 puts. The synthetic summary fixture explicitly has
  no audio and cannot establish playback acceptance.
- Cancellation now persists cleanup intent and retries runtime termination
  independently of inference enablement. The new database regression passed
  against a fresh isolated PostgreSQL database. Migration `0025` was then applied
  locally with `dev:setup`; the rebuilt local scheduled endpoint returned 200.
  Before migration, activity delivery completed but research reconciliation
  returned 500 for the missing cancellation column—notification delivery alone
  did not establish scheduler-wide success.
- Fresh Chrome run `56ff71aa-a418-5113-b1a5-54d233bc83c4` pinned V3 and retained
  note `998e712b-5445-46bf-afc3-032674076b87`. Two source operations and eight
  model operations completed, but the Workflow errored with
  `ThinkPromptValidationError: Think prompt returned invalid structured output`.
  Its completed Think event returned generic `{answer, quality}` prose rather
  than the expected research report contract. No report was published; the
  output-contract mismatch is being fixed separately from context growth.
- Restored “Elon Meeting” audio played in the fresh authenticated Chrome context:
  playback time advanced, `readyState=4`, `paused=false`, and no media error.
  Full repository TypeScript and scoped lint passed before the subsequent
  cancellation-race/output-contract refinements.
- Run `56ff71aa-a418-5113-b1a5-54d233bc83c4` subsequently reconciled to failed;
  Chrome reload retained the safe failure and correct back-to-note link. All
  eight model operations settled usage. The two completed ordinary Firecrawl
  scrapes retained provider request IDs but no authoritative charge receipt, so
  actual units remain null rather than fabricated zero/fixed charges.
- Run `7ec4fb87-a7cb-5bcb-8869-eb5652cbbab9` exercised the schema-repair path.
  Its initial candidate was incomplete; the correction attempted the full report
  but returned 7,132 characters of JSON truncated inside `stopReason` under the
  pinned 2,048-token output limit. It failed without publication. The output
  allowance is being corrected at its typed owner before another real rerun.
- With the 8,192-token report allowance, run
  `c89b25c4-9651-57ab-9f13-ccbbcc63999e` published a complete **insufficient-evidence**
  report and notified the browser. This did not pass useful-answer acceptance:
  dates/objectives were present around offsets 23.5–24k, but the model skipped
  that range while consuming 40,176 evidence bytes on other passages. A bounded
  literal seek in authorized `evidence_read` now allows relevant passage lookup
  with original offsets/provenance; real-provider cited-answer verification is pending.
- After the server restart, the existing-build preview and authenticated Chrome
  session were restored. Run `aabaac1f-1cc0-5a27-8ebe-e31a2fd0965e` reached both
  initial and corrected publication attempts, then failed without publication;
  the exact rejection is under investigation.
- That rejection was traced to incorrect model-generated offsets: all eleven
  excerpts appeared uniquely and verbatim in authorized snapshots, with matching
  source IDs, URLs, and retrieval timestamps. Publication now resolves unique
  exact excerpts to canonical UTF-16 offsets, preserves valid repeated-text
  offsets, and rejects missing/ambiguous excerpts or mismatched provenance.
  Twenty focused tests and affected type/lint/format checks passed; real-provider
  publication and semantic acceptance remain pending.
- Local Chrome cancellation acceptance passed for
  `d161993d-3f10-5d2a-96e4-9a2f8c800914`: clicking **Stop research** changed the
  page to **Stopped**, retained after reload. PostgreSQL records `cancelled`
  and `cancellation_dispatched_at = 2026-11-29T16:13:30.573Z`; the local Workflow
  reports `terminated`. This establishes local UI/persistence/runtime cleanup,
  not hosted acceptance or complete provider-usage settlement.
- Cancellation accounting for that run: all ten known model receipts settled
  (92,930 input / 1,142 output tokens). One interrupted model operation,
  `dab283d0-76a7-5710-a8f9-5741e8aefb58`, remains `submitted` with unknown usage.
  Its Think submission was aborted; no local terminal usage or recoverable
  receipt was found. Receipt-based reconciliation cannot settle it without
  authoritative provider evidence. This is not zero consumption or fully
  reconciled accounting.
- Local run `0ec7335c-c9f3-5fa1-a83a-b45bb2b6836c` passed the requested
  landing-date/objectives comparison: Chrome showed **Completed / Answered**,
  retained the report after reload, opened a NASA citation, and displayed
  **Research ready** in Activity. PostgreSQL retained four supported findings
  and eight citations; all eight pass strict validation without repair against
  the two authorized snapshots, and report/findings-table citations agree.
  Persisted policy has `maxOutputTokens=8192` and `discoverSources=false`, with
  correct note lineage. Both landing dates and principal objectives are supported
  verbatim. An unnecessary time-of-day/coordinates parenthetical remains minor
  scope drift, not evidence of comprehensive absence from linked material.
  All five model operations settled (42,535 input / 2,547 output tokens).
  Both Firecrawl retrievals retain request identifiers but unknown actual units;
  complete service-cost settlement is not established. The visible completion
  notification and `activity-v1` delivery are persisted. Local Logfire export and
  hosted acceptance of these changes remain outstanding.
