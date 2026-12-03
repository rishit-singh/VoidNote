# VoidNote engineering and agent workflow

## Reviewable explanations and progress

Use short outcomes, tiny flow diagrams and relevant code/contract snippets to
make architectural changes reviewable. Link owning files; distinguish existing
implementation from proposed pseudocode. Updates state actual evidence, blockers
and the next action. Diagnostics and supporting tests are not full acceptance.

## Start here

- First, check which skills apply and load them before investigating, planning,
  delegating, implementing, reviewing, or testing. Repeat when scope
  changes. Load `change-with-confidence` for substantive changes and
  `domain-first-stack` for cross-layer architecture or domain slices. The
  project copies in `.opencode/skills/` are canonical.
- Before substantive planning, architecture changes, or cross-layer implementation,
  load `grounded-implementation-planning`. Read the governing plans and trace the
  current contracts and consumers before claiming a capability is missing or
  proposing a parallel system. A high-level checklist is not a sufficient plan:
  name the owning files/functions, proposed payloads, persistence/acknowledgement
  boundaries, compatibility, and intended user-visible acceptance.
- Preserve the approved product destination. Change a plan only for explicit user
  direction or demonstrated constraints/failures, explaining the smallest
  necessary deviation. Distinguish absent functionality from existing but
  disconnected functionality. Reuse existing owners and preserve supported
  contract semantics; do not redefine completion around a standalone subsystem.
- Read the relevant source and current implementation notes before changing behavior.
- `docs/2026-11-14-recording-ux-reset.md` records the recording-first baseline.
  May documents are historical snapshots, not current architecture requirements.
- `docs/2026-11-22-summary-agent-foundation.md` records the bounded Think/Workflow
  proof and its separate provider/product acceptance gates.
- The delivery roadmap lives at
  `/Users/rishit/.opencode/plan/voidnote/2026-11-13-00-shipping-plan.md` when available.
  Reconcile its status against code and deployment evidence; do not assume it is current.
- For profile research and shared memory, reconcile
  `/Users/rishit/.opencode/plan/voidnote/2026-11-25-demo-delivery.md` with later
  execution replans. The intended destination is sourced findings on the mentioned
  people's profiles; a general investigation detail page does not replace it.
- Preserve existing user changes. Do not commit, push, deploy, or rewrite applied
  migrations without authorization for that action.

## Planning checks

- Before adding custom logic, identify the caller and current owner. Check what
  the installed library version already supports and use its native API where it
  meets the contract. Add an adapter only for a concrete local requirement such
  as authorization, a transaction or a runtime boundary.
- Reuse existing scripts and CI entry points. Check their current discovery,
  input assumptions, installed versions and exit behavior for drift. Fix the
  owning script if it is stale and in scope; otherwise route the finding to its
  owner. Age alone does not establish drift.
- Before implementing a change to SQL or to how often an existing database
  operation is called, record:
  1. The user action or job → caller → repository operation, expected result,
     and identity scope.
  2. Expected page or batch sizes and how SQL round trips grow at the outer
     operation, including per-item calls dispatched in parallel.
  3. Predicates, joins, ordering and cursor columns, and how they match indexes
     already in migrations (including partial predicates and unique constraints).
     Justify new indexes with measured plan evidence and their write and migration costs.
  4. The verification case: check result scope, ordering and coverage; measure
     round trips across representative sizes and, for planner claims, inspect the
     real parameterized query with normal planner settings on isolated test data.

  If the change has no database path, record “No database path affected.”

## Modification and module conventions

- Start with the simplest approach that meets the current requirement. Durability
  is required, not a justification for speculative machinery, repeated checks or
  extra persistence. Add complexity only for a demonstrated failure, measured
  bottleneck or explicit product requirement; state the evidence and tradeoff.
- Use domain → responsibility consistently across contracts, server operations,
  persistence, queries, stores, UI, workflows and agents. Cohesive modules may be
  single files; multi-file modules expose explicit `index.ts` exports. Consumers
  use public entry points and internal files import siblings directly.
- Keep public DTOs consumer-specific, server/provider models internal and framework
  routes thin. Preserve stable IDs, source evidence and concurrency tokens.
- Write readable logical stages, named units and multiline complex object/type
  shapes. Enforce supported conventions with lint/format rather than relying on prose.
- Give tunable policy one typed owner with validated defaults/bounds; use named
  constants for domain/protocol invariants. Preserve settings pinned to durable work.
- Show optimistic pending feedback separately from acknowledgement. Successful
  mutations must not wait for background refetch; rollback preserves newer edits.
- Define each command's acknowledgement boundary. Keep accepted work visible
  across stale/missing query projections; read failures are not command failures.
  Rehydrate exact intent and durable acknowledgements, not stale in-flight flags.
  All submission paths share atomic acknowledgement persistence. Follow the
  transition/recovery checks in `change-with-confidence`.
- Review verified lessons at the end of a substantive slice and before major
  refactors/runtime upgrades. Update the owning canonical skill only when evidence
  warrants it. Product decisions and
  deployment evidence belong in project instructions and implementation notes.
- Unexpected failures must reach their identified owner or reporter with enough
  structured evidence to diagnose and recover. An intentionally handled outcome
  must be explicitly classified (for example, a documented not-found fallback);
  best-effort behavior is never silent. Preserve retry/uncertain-outcome semantics.
  Do not log raw secrets, credentials, user content or provider payloads, and avoid
  duplicate reports as errors cross layers. Reuse `src/telemetry/diagnostics.ts`
  where appropriate; do not add one-off wrappers around it. Run
  `bun scripts/audit-swallowed-errors.ts` to review AST-identified candidates;
  it is a heuristic, not semantic proof or an automatic failure gate.
- Operational tooling should prefer small reusable TypeScript/Bun scripts with
  validated inputs, safe output and clear exit status over long CLI bootstrap
  commands. Keep each script focused; do not build a script framework.
- Keep domain → responsibility ownership, explicit public APIs, one typed owner for
  tunable policy, and small readable reusable units. Avoid one-off abstractions that
  merely wrap a single call site.
- Workers AI, Think and ThinkWorkflow are approved for the bounded summary proof.
  Keep inference disabled until a model/environment/budget is explicitly selected.
  The November 29 profile-research slice authorizes summary-triggered research and
  provenance-bearing memory of published person findings using the existing
  memory lifecycle. It does not authorize overwriting authored profile fields.
  Overlap auto-application and unrelated Ask/tool policies still need agreement.

## Model workflows

- Present source content once. Have models select existing people, questions,
  evidence and results by scoped IDs. Resolve IDs to exact quotes, revisions and
  playback links against the authorized snapshot. An ID establishes provenance,
  not semantic support; allow unresolved identities.
- A confirmed speaker assignment establishes who spoke a passage, not whom it
  describes. Store attribution separately from research subjects. Name overlap
  can suggest a match; its absence must not erase a cited candidate. Require a
  resolved subject before attaching personal findings or memory to a profile.
- Prefer one keyed operation accepting one or many items. Define per-item
  results, bounds, duplicate handling and the atomic commit boundary. Preserve
  independent successes, external operation receipts and uncertain charges.
- Name the bootstrap key, immutable evidence owner, working context owner and
  live authority checks. Reuse verified immutable projections within their run;
  recheck authorization, cancellation and revisions at effect boundaries.
- Bound stored evidence separately from the model request, including reserved
  output. For multi-call work, checkpoint coverage and receipt identity per
  call. Never claim complete coverage for skipped pages.
- Classify permanent capacity blocks and stale sources inside the owning step
  before retry backoff; reserve retries for recoverable failures. Measure first
  dispatch, preparation, retry sleep, model wait and publication separately.
- Use one current writer. Retain historical readers independently of executors;
  check live jobs, checkpoints, offline evaluation and supported replay before
  retiring an old prompt or tool contract.

See [workflow evidence and recovery](docs/2026-11-30-workflow-evidence-and-recovery.md)
for the staging failures and regression criteria behind these rules.

## State architecture

The target is tRPC + TanStack Query for application server state. Migration is
incremental: identify remaining legacy paths explicitly instead of describing the
target as already implemented.

- Use typed tRPC procedures over existing authorized repositories. Keep binary
  audio streaming, signed provider callbacks and authentication transport at their
  appropriate HTTP boundaries.
- TanStack Query owns remote records, query status, pagination and freshness.
  Use generated query keys/options; do not introduce component fetch effects,
  request-counter refs, or another authoritative server-data store.
- Local stores own unsaved drafts, durable pending commands, preferences and
  runtime capture/playback state. Component state owns temporary view interactions.
- Every query declares identity scope, freshness, pagination and invalidation
  dependencies. Every mutation defines cache updates and related invalidations.
  Do not invalidate the entire application after ordinary mutations.
- Server QueryClients/context are request-scoped. Browser providers remain stable
  across routes and isolate authenticated user/workspace generations.
- Cancel outgoing reads and reject late completions on scope changes. Clear the
  outgoing in-memory cache without deleting recoverable local work.
- Use narrow subscriptions and structural sharing. Memoize measured expensive
  derivations rather than wrapping every component. Refs remain appropriate for
  audio/DOM handles and imperative resources, not mirrored server state.

## Hydration and recovery

- Each persisted store declares its owner, schema version, hydration status,
  merge rules and reset behavior. Authentication, local recovery and query loading
  are distinct states; failure is not an empty successful hydration.
- Bootstrap once per verified scope. Deduplicate hydration, avoid unrelated eager
  fetches and validate recovered records with bounded work. A route waits only on
  the prerequisites of the feature it uses.
- Persist only intended local data. Do not serialize credentials, runtime handles,
  object URLs or the entire remote query cache by default.
- Hydration/background refresh must not overwrite newer drafts or newer in-memory
  recording manifests. Keep server revisions and local draft generations separate.
- Preserve exact command IDs and payloads across uncertain outcomes. Persist the
  command before sending it; ordinary query retries are not mutation recovery.
- Coordinate focus, reconnect and cross-tab invalidation centrally. Notify peers
  of scoped changes; do not trust broadcast payloads as authoritative records.

## Product invariants

- One recording per note. Capture/upload retain their original owner; playback
  follows the opened note. Navigation must not destroy active capture.
- Audio chunks remain durable in IndexedDB; private remote artifacts live in R2.
  Preserve resumable bounded-memory uploads and private authorization boundaries.
- Postgres owns domain state. Retain transactions, revision conflicts, receipts,
  deletion guards and reconciliation of uncertain provider submissions.
- Preserve source utterances and stable person/segment identities. Grouped passages
  are projections; corrections and Undo retain their underlying edit mappings.
- Use existing shadcn components and the established Paper-derived design.
  Visible controls must correspond to implemented behavior.

## Adaptive delegation

- **Reconciler (normally the main agent):** verify scope/roadmap, define shared
  contracts, assign file ownership, integrate results and report actual status.
- **Implementer:** complete a bounded slice and its focused verification.
- **Independent reviewers:** use `standards-reviewer` for boundaries and
  simplification and `correctness-reviewer` for behavior and recovery. Give them
  the same candidate and collect separate findings before reconciling them.
- **Test agent:** use `test-agent` for evidence from existing checks. It can
  inspect fixtures during implementation; run against the integrated candidate
  and recheck affected evidence if the inputs change.
- Small isolated changes can stay with the main agent. Medium work usually needs
  one implementer plus main review. Cross-cutting work benefits from parallel,
  disjoint implementers and an independent reviewer. Start with 2–3 active agents;
  add agents only for useful independent work. No orchestration framework required.
- Every handoff states goal, acceptance criteria, exclusions, existing findings,
  shared contracts, owned files, allowed actions, relevant tools/skills and checks.
- Define contracts before parallel edits. One owner per shared file. The reconciler
  owns shared config, migrations, dependency installation, builds, browser
  preview and deployments unless explicitly delegated. Route fixes to the file
  owner and coordinate shared test databases and generated outputs.
- Route tools by task: Paper/shadcn/browser for UI; repository/database/framework
  docs for data; Cloudflare/Wrangler for runtime; Logfire for telemetry; Nulldown
  for hosted plans when applicable and authenticated. Verify actual tool
  availability; prompt guidance is not enforced tool isolation.
- Agents return changes, verification evidence, unresolved issues and integration
  needs. Route findings to their owner and rerun only affected checks.

## Verification and delivery

- In this project, **testing** means verifying the requested end-to-end user
  behavior in its intended deployed environment, with real authentication,
  storage, enabled background providers, semantic quality, UX, notifications,
  recovery, telemetry and usage checked as applicable. Unit, mocked, integration,
  build and health checks are supporting evidence, not completion. A disabled
  feature blocks acceptance: report the exact blockers rather than claiming it was
  fully tested. Keep actual paid calls within existing authorization; never infer
  or silently grant a new allowance.
- Production delivery belongs to `.github/workflows/ci.yml`: checked pushes to
  `main` deploy the tested build, record its commit/Cloudflare version and run a
  health smoke test. PRs and manual dispatch of CI run checks only. Manual
  dispatch of [Staging](.github/workflows/staging.yml) can migrate and deploy.
  Treat local Wrangler deployment as an explicitly authorized recovery exception,
  not normal delivery. Commit/push/merge authorization remains separate from
  implementation.

- Use Node 24 and Bun; preserve `bun.lock`. Keep secrets out of commands/output.
  Do not include local credential files in source searches.
- Run checks appropriate to the change. For state work, prioritize request
  deduplication, hydration races, exact retries, pagination and account switching.
  For database tests, confirm a dedicated empty `TEST_DATABASE_URL` and
  coordinate its exclusive use; fixtures apply migrations and tear down tables.
  Never fall back to application data.
- Prefer `bun run check` for CI parity: it checks formatting, generates types
  once, then runs module boundary checks, ESLint and TypeScript. For focused
  verification, use `bun run format:check`, `bun run lint:modules`,
  `bun run lint` or `bun run typecheck`.
- Run `bun run test:db`, `bun run build:worker` and `bun run test:e2e` as
  applicable. Browser tests use the built Worker preview, not an unrelated dev server.
- Do not repeatedly run a full suite after focused fixes without a new reason.
  UI screenshots, mocked browser tests, real-provider checks and hosted acceptance
  are distinct evidence. Do not claim one establishes the others.
- Report implementation, verification and deployment separately. Update relevant
  docs and roadmap status when authorized; retain explicit outstanding work.
