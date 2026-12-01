# Summary tolerance and native chat admission

## Scope and delivery

The December 1 user direction selects two implementation slices: forgiving
unknown Summary action owners while preserving profile links, then native durable
chat acceptance with asynchronous Postgres write-back. This explicitly changes
the previous SQL-first acceptance decision. It does not authorize deployment,
new provider calls, or replay of uncertain operations.

The subsequent user instruction authorizes staging delivery. Production promotion
remains unauthorized. The staging rollout starts from `b79a5ea` with
`ASSISTANT_NATIVE_ACCEPTANCE` false in every environment.
Native acceptance was subsequently enabled in staging by phase two below.
Tests with controlled providers do not establish hosted latency.

Local implementation and scoped verification are complete. Independent final
review cleared all identified blockers, including pagination-safe lost-ACK
reconciliation. The final Worker build passed after that correction.

## Summary: isolate optional action failures

`src/ai/summary/output.ts` selects the new `summary-v14` contract. Its shared
projector validates action witnesses before resolving unknown owner handles to
an unassigned owner. Invalid optional actions are omitted with bounded, fixed
uncertainties and a categorized diagnostic. Valid claims, anchored owners, exact
citations, and research subjects retain their existing paths.

`src/ai/summary/draft.ts` retains strict core claim, citation, compression and
output-size validation. Historical pins remain strict. No personal finding or
memory is attached to an unresolved research subject.

The saved Sales Call failed at the V13 action-owner projection. Replaying the
captured model-visible output also exposed duplicate action references. Local
V14 projection preserves independent Summary/research content. That replay used
reconstructed source identities, not the original checksum-verified snapshot or
SQL publication. The existing failed V13 job has not been regenerated or repaired.

## Chat: acceptance and publication are distinct

```text
authenticated command
  → authorized thread/bootstrap read
  → immutable workspace-wide command identity
  → local durable receipt + Think submitMessages
  → acknowledge / native execution / provisional output
      ├→ retryable SQL admission projection
      ├→ local provider receipt → asynchronous SQL usage export
      └→ tools and final source-fenced SQL publication
```

Owners:

- `src/ai/assistant/agent.ts`: command acceptance, native submission/recovery,
  cancellation, local execution state, and projection reconciliation.
- `src/db/assistant/admission.ts`: bootstrap authorization, immutable acceptance
  projection, ordering, exact replay and typed permanent rejection.
- `src/ai/assistant-runtime.ts` and `src/db/usage/repository.ts`: durable usage
  claims/totals and idempotent SQL export. Unknown counts remain unknown.
- `src/server/trpc/assistant.ts`: transport, ordered history composition, archive
  reads and backward-compatible cancellation.
- `src/queries/assistant.ts`: additive native-acceptance negotiation and exact
  Stop routing. `assistant-admissions.ts` owns the paginated rejection archive.

Think 0.24 already supplies durable FIFO submissions, stable submission identity,
native streaming, cancellation and restart reconciliation. Its WebSocket
`messageConcurrency` busy/drop setting does not apply to `submitMessages` RPC.
The application retains only serialized admission and one active turn, not a
second execution queue. Pending final publication remains explicit backpressure:
new model work does not bypass unsaved source-fenced answers.

Native idempotency is per thread DO; existing application turn IDs are
workspace-wide. A command-scoped instance in the existing Assistant namespace
stores an immutable identity hash before execution. This receipt has no expiry,
lease renewal, scheduling or inference. It prevents the same command ID being
executed in different threads before SQL catches up.

Native active state replaces repeated full execution reloads. Live authorization
still runs immediately before provider I/O. Tools depend on an exported SQL turn
and retain their repository authorization/revision checks. Final publication
retains source validation and cancellation fencing.

Provider claims are durable locally before dispatch. Exporting a receipt never
authorizes inference replay. Complete raw provider totals are saved locally;
SQL settlement is asynchronous. A durable bounded cursor rotates failed receipts
so a bad first batch cannot starve later accounting.

## Recovery and readers

- A local receipt without a native submission resubmits the same native identity.
  An existing terminal native submission recovers its application publication
  hook. Paid uncertainty never becomes a new model attempt.
- Stop is local before admission export. When terminal publication is already in
  flight, SQL determines the winning terminal result; the response does not claim
  cancellation if completion already committed.
- Permanent admission projection failures are distinguished from retryable busy
  or database failures. An authorized, paginated DO archive retains their exact
  accepted commands and safe failure receipts before retiring native work.
  These failures remain separate from the canonical SQL message sequence.
- History observes the DO snapshot before SQL. Acceptance sequence prevents a
  stale local snapshot replacing a newer SQL turn. An archive revision refreshes
  the generated archive query even when history polling supplies the terminal
  update instead of a socket. A rejected export is not proof that SQL never
  committed: a lost acknowledgement followed by revoked access can yield both an
  archive and a committed message. The authorized SQL reader checks the exact
  turn across all message pages before emitting an absence marker; absence from
  the newest page alone cannot remove cached history.
- Old clients omit `acceptance: "durable-v1"` and continue to wait for SQL
  projection before acknowledgement. Their turn-only Stop resolves the thread
  and reaches the same native cancellation owner.
- RPC rejection envelopes distinguish definite pre-admission rejection from
  failures after durable acceptance. Exact historical receipts remain readable
  while a later turn is busy.

## Rollout boundary

The first deployment keeps native acceptance off so old HTTP SQL writers cannot
race newly enabled DO acceptance. After the new HTTP/DO versions have converged
and old requests have drained, separately enable native acceptance and perform
authenticated hosted acceptance. Do not use the rollout switch as a rollback to
SQL-only writes while unexported native commands exist; retain the gateway and
reconciliation owner, or drain it first.

New native RPCs require a read-only convergence check before enabling paid work.
The legacy execution reader remains necessary for already-admitted SQL turns.

## Verification ledger

Completed supporting evidence:

- Summary: 66 focused projection/draft/prompt/research checks and a real Workflow
  regression with a controlled provider; independent Summary review found no
  blocking issue.
- Native chat: 14 Miniflare/real-Think regressions, including held SQL export,
  provisional output, exact replay, busy admission, Stop, eviction/restart,
  missed terminal hooks, global command identity, rejection archival, Stop after
  archival and stale recovery-hook isolation.
- SQL: 12 admission regressions; 23 existing assistant repository checks;
  8 native usage-export and 10 existing usage checks.
- Usage runtime: 10 controlled tests covering durable claims, delayed totals and
  fair reconciliation.
- Legacy chat/output: earlier 114 passes and one intentionally skipped
  SQL-composition case; after the last runtime changes, 105 affected runtime and
  output tests passed. The separate production-composition test then passed
  against isolated PostgreSQL, with no skip or provider request.
- Full database runner: 829 passes across 87 passing suites. The activity suite
  initially failed on a local connection timeout before schema bootstrap; its
  targeted rerun passed all eight tests. No application database was used.
- Ordered history: ten focused checks, including committed SQL input after a
  lost export acknowledgement and paginated absence handling.
- Exact SQL rejection lookup: five isolated-database checks passed, including
  older-page committed messages, absent turns and ownership enforcement.
- Browser query recovery: 36 focused tests passed, including rejected receipts,
  authoritative SQL preservation on older pages and exact retries.
- Whole-project typecheck, lint, formatting and final Worker build passed.
  Affected E2E test types and focused lint passed after fixture corrections.

Built-preview browser checks initially passed 12/19: six failures were strict
fixtures missing the new send/Stop negotiation fields, and one used a heading
selector for an existing plain-text empty state. Those fixtures and the final
cache correction are complete. The final built-preview run passed all 19 Ask,
layout and archive scenarios. These browser checks use controlled API fixtures,
not hosted authentication or model providers.

The local checks above did not perform hosted model acceptance or measure
first-visible-text latency. Subsequent staging delivery is recorded below.

Staging delivery is now authorized through the existing staging CI workflow:
first deploy the compatible gateway with native acceptance off, then enable it
only for staging after that deployment converges and old requests drain. This
does not authorize new model turns or regeneration of the failed Summary.

### Staging phase one

CI run `46618247012` deployed commit
`a3762a00996af635038f39e31459cea421159074` as Cloudflare version
`b91b6174-6ee8-4f56-95bc-a8446377d22f`. All staging CI gates and health smoke passed;
Cloudflare reports 100% on that version. Authenticated reads of existing threads,
history and the rejection archive passed, with no model turn submitted.

### Staging phase two

CI run `46619674025` deployed commit
`b7d253b7e3f909f4d6cc4d5f355c790d20ee2c5a` as Cloudflare version
`1f1d1df9-af91-4758-a04b-b4749ceaff1e`. Its delivery artifact confirms successful
deployment and health smoke; all CI gates passed. Native acceptance is selected
only in `env.staging`; the base, development and production flags remain false.
Dedicated post-cutover authenticated read checks remain pending.

Later user-originated Sales Call turns exposed retrieval exhausting the context
allowance before artifact creation. The new standalone Ask slice records this
separate failure and acceptance work in `2026-12-01-standalone-ask.md`.
