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
