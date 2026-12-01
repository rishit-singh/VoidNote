# Standalone Ask and conversation analysis

## Selected delivery

The December 1 user direction prioritizes one complete demo:

```text
Standalone Ask → find a named conversation → activate relevant native skills
  → retrieve evidence → draft debrief/agenda → save artifact → reload/reopen
```

Implementation and staging delivery are authorized. Production promotion and new
paid acceptance calls remain separate. Luna implementers and an independent
reviewer are used for the bounded slices.

## Owners and contracts

- `src/ai/assistant/skills/`: a new `assistant-skills-v7` manifest automatically
  routes substantive analysis to credibility, engagement and dynamics skills.
  Native `activate_skill` loads their instructions; no application skill router
  or second agent is introduced. Historical bundles remain readable.
- `src/ai/assistant/tools.ts`, `evidence.ts`, `agent.ts`: v7 compact source
  references resolve to full retained provenance before the existing artifact
  repository. Continuation handles preserve the exact cursor and filter scope.
  References are turn-bound and durable before model exposure.
- `src/ai/assistant-services.ts` and transcript readers: bounded reads and
  byte-fitting pages retain truthful coverage and cursor continuity.
- `src/db/assistant/knowledge.ts`: existing authorized artifact transaction and
  operation receipt remain the save acknowledgement boundary. Unknown write
  outcomes must not become replacement operations.
- `/ask`, `AssistantPanel`, assistant query/recovery owners: standalone threads
  use existing nullable-note server support, with thread-specific recovery.
  Note-bound drafts and pending commands retain their existing recovery path.

The v7 creation skill uses `sourceRefs` in model inputs; repositories continue
receiving their established full `sources` contract. Saving reports defaults to
a Markdown artifact. A proposed agenda is authored preparation, not a recorded
decision or a structured agenda subsystem.

## Evidence and completion

The skill catalog currently loads all nine v7 skills without invalid entries,
and its fixture resource is readable through the native source API. Independent
skill review requested explicit harmony guidance and fixture/tool registration
checks; both were added.

Independent runtime review closed invalid-reference classification, final tool
result byte accounting and terminal-reference cleanup findings. Invalid references
are definitive failures before service dispatch; retryable publication preserves
the references until terminal write-back succeeds.

Supporting verification so far:

- Eight skill tests and 54 authentication tests pass.
- Full database runner: 854 passes, zero failures. This includes standalone
  null-filter isolation for threads/artifacts and 41 query/recovery checks.
- Full application, Worker, tooling and test TypeScript gates and full lint pass.
- The new PostgreSQL pagination suite passes both cases, including ordered
  byte-bounded continuation and explicitly truncated large passages.
- The initial full Worker run encountered local disk exhaustion and one stale
  default-pin assertion. After clearing generated build cache and updating the
  assertion, all 113 affected runtime/reference/selective-context/Summary checks
  passed. The 320 MiB recording-upload check passed separately.
- The staging Worker build passed after the runtime and UI review corrections.
- Browser integration corrected an immediate-visibility race in the fixture's
  opener, then identified a first-note composer disabled before a thread exists
  and an Activity-button overlap with standalone New conversation. After both
  fixes, the standalone thread-switch case exposed an accepted-message indicator
  leaking from the previous thread and disabling Send. Mutation feedback is now
  scoped to its command's thread. The final 11 assistant scenarios pass, retaining
  the nine passed layout/archive scenarios: all 20 targeted browser cases pass.
  These use controlled API fixtures, not hosted authentication/model providers.
- Final staging build and deployment packaging dry-run pass.

Final recovery review removed migration branches for a never-deployed intermediate
format. Note-v1 keys remain intact; standalone recovery is per user/workspace/thread.
Corrupt discovery blocks new sends visibly, and pending/cancellation/prepare thread
identities must match the recovery key.

Local supporting checks and independent review are complete. Staging CI run
`46640989008` for commit `b8d37e3` passed format/lint/types, then stopped on one
native-admission recovery assertion (expected one terminal completion immediately
after reconciliation; observed zero). Its 349 other Worker checks passed, with one
existing skip. Deployment did not run. The test now waits for the fixture's existing
completion signal before asserting one completion and one model request, preserving
the exact-ID/no-replay assertions. All 14 native-recovery tests pass locally; no
application runtime change was needed. The full local Worker rerun used concurrency
two after host resource pressure; its only remaining failures were database-backed
tests because the isolated PostgreSQL server had stopped. After restarting that
test cluster, all six affected database/Worker checks passed. All Worker cases now
have passing local evidence, with the existing intentional skip retained.
Previously passed database/auth/build/browser evidence remains valid for this
test-only correction.

### Staging delivery

Run `46644752698` passed every CI gate and deployed
`2b7d6dd6677bf04e46349ec23a2d93c0e4cc91d9` as Cloudflare version
`e435274b-a8d8-499f-a619-29ac918f0ab1`. The delivery artifact confirms successful
deployment and health smoke. The deployed `/ask` route responds successfully.
This route read is not authenticated model acceptance; no new paid model turn was
submitted during this delivery verification.

Catalog/schema checks do not establish actual model skill selection or report quality. Hosted
acceptance must inspect the real saved document, citations, reload behavior,
usage receipts and pending research, with authorized model calls.

## Subsequent destination

Background revisioned context snapshots and bounded batch reads remain planned.
Summary engagement/alignment, structured agendas, profile research and memory
acceptance, and a deduplicated application-origin opening turn remain explicit
follow-on work. This release does not complete those journeys.

## Chat startup follow-up

The user selected a bounded startup improvement before demo/UX cleanup. The
existing thread agent remains the durable command/execution owner; Postgres
admission projection, usage export and terminal publication keep their existing
reconciliation paths.

```text
fresh authorization + locked admission/tail read
  → local durable command + native Think submission
  → empty/local historical context + live summary/receipt checks → stream
      └→ asynchronous SQL write-back → background context refresh
```

- `src/db/assistant/admission.ts` batches command existence, active-turn and tail
  reads into one snapshot after the existing lifecycle locks. It retains
  workspace/member → note → thread lock order and exact historical replay.
  The initial unlocked single-query proposal was rejected during review because
  it weakened the concurrent revocation/deletion contract. This slice reduces
  admission round trips; it does not remove SQL authorization from startup.
- `src/ai/assistant/thread-context.ts` owns one private version-1 DO storage
  snapshot, scoped to workspace, actor, thread, history limit and the exact SQL
  predecessor message ID. DO storage provides the memory cache and restart
  persistence. The 120 KiB cache bound causes oversized histories to bypass
  caching, never silent truncation.
- `src/ai/assistant/agent.ts` uses this snapshot for native v7 conversation
  context. An empty canonical thread skips history and derived-summary reads.
  Historical replies remain historical context, not current source evidence.
  Saved summaries, research-operation acknowledgements, provider authorization
  and tool/publication source checks retain their live reads.
- Successful terminal publication retires the active slot before refreshing the
  snapshot in the background. Refresh failure is diagnosed and invalidates the
  cache; the next turn falls back to SQL. Generation fencing prevents an older
  background read from replacing newer context. There is no additional writer
  queue: default DO storage gates and the ordered write buffer protect the
  synchronous generation-check → put boundary.
- Historical v1–v6 turns and SQL-admitted execution retain their readers.
  No migration, namespace, public client payload or provider policy is added.

Independent runtime and database review found no remaining integration blockers.
Supporting verification: all 20 native-admission/Think checks pass, including warm
history with SQL history disabled, eviction, changed-tail reload, invalid/scope-
mismatched snapshots, refresh failure/held refresh, and existing exact-command,
cancellation and publication recovery. Snapshot tests wait for the actual local
storage write acknowledgement. All 855 database checks across 89 suites and 54
auth checks pass. Application/runtime/test types, lint, formatting, staging Worker
build and packaging dry-run pass. The remaining Worker suite passes 336 checks
with one existing skip, for 356 Worker passes total. It ran with concurrency two
to bound local resource pressure; the native suite ran separately.
Local execution uses Node 24.23.0, Bun 1.4.0 and isolated PostgreSQL 16; staging CI
also exercises PostgreSQL 17.

The user authorized exactly two short hosted model turns to measure startup and
follow-up continuity, requesting no research or external tools. The browser is
currently signed out; those turns require sign-in and the new staging deployment.
Hosted first-token latency and analysis/save/reload acceptance remain separate
from controlled-provider recovery checks. No new hosted model call has run yet.
