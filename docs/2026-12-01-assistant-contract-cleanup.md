# Assistant contract cleanup

## Scope and observed failure

The December 1 Joe Rogan profile request read the existing contact and published
research, then made three rejected profile writes. Trace
`49b1967f84ee8cf32ce1695d52ed4c05` records missing exact publication metadata,
an invalid URL alias, and a second missing-publication rejection. The model also
supplied contact revision 1 although the read returned 0. No profile write
succeeded. Eight model steps ended without a usable final reply.

The v7 runtime removed full `sources` from all model-visible reads but resolved
`sourceRefs` only for artifact creation. Profile and memory writes still required
full sources. This was an incomplete contract migration; passing artifact-save
checks did not establish profile or memory acceptance.

## Selected correction

```text
Pinned execution contract
  → bounded evidence read + selectable source references
  → profile / artifact / memory command
  → server resolves exact provenance
  → live repository validation + transaction + receipt
```

- `src/ai/assistant/tools.ts`, `skills/`, and `config/assistant.ts` own the current
  v8 model contract and its pin. Runtime and services select behavior through
  `resolveAssistantExecutionContract`; previous tool inputs remain bound to
  their original pins.
- `src/ai/assistant/agent.ts` resolves model inputs before service dispatch;
  `runtime-references.ts` owns scoped durable reference validation.
- `src/ai/assistant-services.ts` retains repository composition.
- `src/db/assistant/profiles.ts`, `knowledge.ts`, `shared.ts`, and
  `research-sources.ts` retain live authorization, field ownership, revision and
  publication checks. Model-visible handles are not authorization or proof that
  a citation semantically supports a proposed field.
- New profile reads use unambiguous person/contact revision names in the current
  model projection. Historical service/public DTOs remain decodable.
- Current model reads associate each reference with its evidence kind, ID and
  label. Profile/artifact/memory tools accept only reference strings from the
  same turn. Artifact inputs enforce the existing repository limit of 30 sources.
- A malformed resolved input is a definite rejection before service dispatch.
  Publication receives the same resolved mutation input as the repository
  receipt. A final reply that is only a promise to investigate surfaces the
  last rejected/uncertain write when applicable.
- A changed model input contract needs a distinct durable pin for new turns;
  ordinary prompt maintenance does not justify another parallel executor.

The save acknowledgement remains the existing atomic domain write and operation
receipt. Lost responses retain the original operation ID and exact inputs;
uncertain effects never become new submissions.

## Bounded SQL changes

- Fetch latest ownership for every patched profile field in one set-based query
  (up to three statements reduced to one).
- Share the locked admission snapshot between preparation and acceptance/export.
  Read the tail ID and sequence from one lookup. The fresh acceptance/export
  snapshot replaces three statements with one after the existing locks.
- Preserve lifecycle lock order, exact replay checks, sequence fences and
  user-authored-field protection.
- Source validation already has transaction-scoped dependency memoization and
  published-research caches. Preserve its cycle, depth and supersession semantics;
  do not replace that graph traversal with indiscriminate parallel queries.

## Legacy retirement evidence

Current code contains v1–v7 executable tool/skill contracts and recovery for
SQL-admitted turns. Native admissions may also exist solely in DO storage before
SQL export; SQL status alone cannot establish that an executor is unused.

This session has no staging/production database credentials available, and the
existing application readers do not provide an exhaustive namespace-wide
inventory of active DO checkpoints, pending publications and usage exports.
Consequently wholesale executor deletion is not justified by the available
evidence. Isolate compatibility definitions from current execution, retaining
only their existing semantics.

Before deleting a historical executable pin, establish all of:

1. No new admission selects it in the target environments.
2. No queued/running SQL turn or DO submission/checkpoint requires it.
3. No admission/publication/usage export or uncertain operation needs its recovery.
4. Supported replay/evaluation consumers have been migrated or explicitly retired.

Historical message, research and receipt readers are independent of executor
retirement. Do not delete saved evidence, modify pending command fingerprints or
rewrite applied database migrations to remove a code branch.

## Verification and delivery

Local verification passed: 361 Worker checks with one existing skip, 856
database-runner checks across 89 suites, and 54 auth checks. Typecheck, lint,
formatting, staging Worker build, and packaging dry run passed.
Controlled Think runtime checks exercised published research references through
profile and memory write acknowledgement (including contact revision zero) and
the final error after a definite rejection. Native recovery checks cover warm
history and eviction/stale-tail fallback with both v7 and v8. Independent review
found no remaining integration blocker. Hosted profile reload and recall are
still unverified.

Staging delivery is authorized through the checked staging workflow. No
additional paid provider turn or replay of the failed request was performed
during verification.
