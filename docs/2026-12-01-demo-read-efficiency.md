# Demo read efficiency and acceptance receipts

This batch follows the reconciled shipping plan's CI/startup/cache slice. The
existing Postgres acknowledgement boundary remains authoritative. Main owns
integration and delivery; separate implementers owned Assistant acceptance and
browser research reads, with an independent recovery/simplification review.

## Connected changes

```text
persist exact local command → reuse verified thread (open only when unknown)
  → SQL acceptance + persisted message/predecessor receipt
  → scoped cache merge → detached projection refresh
  → existing native output stream → SQL terminal publication
```

`src/db/assistant/turns.ts` shares one admission transaction between the existing
turn-only caller and `requestTurnReceipt`. `assistant.send` adds `userMessage`,
`acceptanceSequence`, `previousMessageId`, and `replayed` to its existing turn
fields. Exact replay returns its original message/position even after newer work.
Disabled inference still permits reading an already-accepted command.

`src/queries/assistant.ts` skips `open` only for a verified scoped thread. It
cancels competing history reads, merges by persisted identity and uses the
server-owned predecessor to establish contiguous history. An unseen intervening
exchange, missing page or replay-publication gap triggers scoped recovery rather
than a fabricated complete history. Newer active/terminal observations win.
Successful acknowledgement does not await replacement network reads.

`src/lib/query-runtime.ts` distinguishes acceptance hints: the sending tab
refreshes thread/conversation-summary projections without reloading merged
history or unchanged artifacts; a peer refreshes history as well. General
changes/cancellation retain the existing broader invalidation.

`researchRuns.listItems/status` add browser-specific projections:

```ts
{
  (id, workspaceId, question, status, stage, quality, error, updatedAt);
}
```

The existing authorized repository shares selection/filtering for these reads.
Full `list/get`, saved evidence and model-facing tools retain their contracts.
Compact status never replaces report detail. Revision changes refresh detail;
saved evidence survives a failed refresh. Queued polling backs off to 30 seconds,
running polling uses five seconds, and terminal polling stops. Shared activity
invalidation includes both compact endpoints and coalesces completion batches.

## CI failure diagnosis

- **Activity:** the fixture asserted request identity after an awaited response
  against a mutable session. A controlled old-response gate reproduces the exact
  CI mismatch. Assertions now use request-arrival identity; new-scope lease,
  distinct ticket and old-socket closure assertions remain. Both Activity cases
  passed against the unchanged built runtime. This is a fixture repair, not
  evidence of a new application account-isolation defect.
- **Research refresh:** the fixture now deliberately triggers the stale refresh
  boundary and preserves the saved-report/error assertions.
- **Research-in-Ask:** the fixture recognizes the existing thread-output lease.

## Verification

- Independent review closed the missed-intervening-turn ordering finding after
  adding the persisted predecessor anchor and paginated/unpaged regressions.
- Assistant focused checks: 30 query cases and 23 repository cases.
- Research focused checks: 14 repository cases and five query cases. A large
  saved-report fixture verifies compact payload is less than one tenth of full
  detail and that compact list/status each use two scoped selects.
- Shared invalidation: seven cases, including local versus peer acceptance,
  unrelated scopes, initial-read cancellation and completion-batch coalescing.
- Full isolated database command: 793 passes across 85 files, zero failures.
- Auth: 54 passes. Worker checks: 328 passes across the main run and the two
  database-enabled follow-ups, zero failures; one existing intentional skip.
- Full typecheck, lint and formatting passed. The swallowed-error heuristic was
  reviewed for touched owners; its existing cancellation catch delegates
  notification reporting to the shared query runtime.

- Full built-production-preview browser suite: **235 passed, one skipped**,
  including all three formerly failing cases, second-send request counts, compact
  research refresh/terminal polling, Chromium and the focused WebKit projects.
- Production Worker packaging dry run passed.
- Full staging Worker build and staging packaging dry run passed.

Staging delivery and hosted read-path evidence are recorded when their checks
complete. Supporting tests are not real-provider semantic acceptance.

The first production build completed Next compilation/type generation but exited
at OpenNext's server-bundle step with no actionable diagnostic. Repeating only
that step with `--skipNextBuild --trace-uncaught --trace-warnings` succeeded using
the same compiled app. The initial exit's cause is unestablished; it did not
require a source change. The isolated Assistant query check uses the repository's
Bun runner (30 passes); an extra Node invocation completed its assertions but
retained timer handles and was stopped, rather than treated as a completed gate.

## Explicit remaining boundaries

Profile contact-history compaction needs a separate list/detail cutover retaining
subject-filtered citations, original retry payloads, revision warnings, legacy
batch evidence and latest-useful-result selection. This batch compacts canonical
browser task lists and status polling.

The saved research failures and unresolved operation identities remain unchanged.
The original Summary regeneration and two Ask turns are consumed. This batch
does not establish improved model time-to-first-text or close the full
Summary → useful research → correct profiles → memory → sourced recall journey.
User-run podcast/call cases remain the semantic acceptance evidence.
