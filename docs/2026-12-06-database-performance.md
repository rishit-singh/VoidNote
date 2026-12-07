# Database performance and domain interfaces

Implementation baseline: `42a41b00323823812555cfd20bf6bfa3b3f62660`, in the
`fix/database-domain-performance` worktree. The original foundation checkout is
preserved. Governing plan:
`/Users/rishit/.opencode/plan/voidnote/2026-12-06-database-performance-and-domain-modules.md`.

## Scope and ownership

Summary and Ask implementers own separate read/publication modules. Main owns
shared entry points, session, lint policy, preview configuration and integration.
Independent standards and correctness reviews precede final verification.
R2 snapshot migration and destructive schema removal are deferred.

Public operational modules expose a default domain API with short responsibilities,
for example `session.read({ principal })`. Types, schemas, hooks and framework
exports keep their named interfaces. Database clients remain request/step scoped.
Consumers use public entry points; internal modules use sibling imports.

## Query review

### Returning session

`workspace.session` and `/api/session` → `server/session.read` →
`repository.ensureWorkspace`.

Identity is the verified principal's owned workspace. The returning path selects
workspace identity, membership lifecycle, cached profile email and existence of a
live person in one data statement. Unique `workspaces.owner_id`, the membership
primary key and scoped people indexes serve these predicates; no index migration.
Result cardinality is one regardless of workspace size. Only an existence probe
touches people; their content is never transferred.

The successful fast path takes lifecycle SHARE locks but performs no writes or
self-profile advisory lock. Repair exits the read transaction first, then uses the
existing serialized provisioning transaction. Changed email and genuinely absent
seed data still repair; revoked/deleted access is rejected.

Regression evidence: 33 repository tests passed on isolated PostgreSQL 17,
including unchanged profile row version, changed email, concurrent seed repair,
concurrent first sign-in and revoked/deleted scope.

### Summary and Ask reads

Summary RPCs → `server/summary.read` → `analysis.create(db).read`; Ask RPCs →
`server/ask.read` → `assistant.create(db).read`.

Summary overview/history use three statements; status/result/evidence use five,
excluding transaction control. History remains three statements at 1 and 31 saved
versions; cursor validation adds one. Ask history stays within six statements
including transaction control for page sizes 1/30/50 over 102 messages. Its single
data statement returns coherent page/active/latest/replay metadata. DO admission
is still read before SQL. Current membership and lifecycle fences remain.

Actual publisher barrier tests prove display reads finish before publication
commits. Historical evidence uses the current reader's authorization and original
snapshot. No new indexes or hosted latency improvement is claimed.

### Transcript

Browser pages and filtered Ask evidence use a warm SHARE path. Cold misses end
that transaction before reauthorization, UPDATE fencing and materialization.
Measured statements: browser cold 12, warm 6; filtered Ask warm 5. Warm paths
perform no writes. Existing scoped active-page indexes and `limit + 1` bounds
remain; correction and Undo identities are unchanged.

### Ask publication and cache

Publication discovers the recursive source closure, takes deterministic
transaction-owned fences, revalidates the closure, then batches transcript
snapshots. Memory fences use NOWAIT to avoid the existing target-first revision
writer inversion. Exhaustion stays transient, preserving pending completion;
SQL-only retries reuse the original publication identity and model output.

Measured total statements for 1/30 transcript citations: **19/19 direct,
23/23 nested**. Existing scoped PK/run indexes support the batches. Specialized
Summary/research provenance readers remain; broader batching is outstanding.

Internal receipts carry canonical committed messages and sequence/predecessor
identity. The DO appends only when scope, cache generation and continuity agree;
otherwise it refills from SQL. Lost acknowledgements reach fingerprint replay
without repeating inference. Browser turn DTOs retain their prior shape.

### Activity and accounting

Activity delta reads use one authorized statement. Browser catch-up is coalesced;
healthy overlapping lease renewal preserves continuity, while reconnect/wake and
safety polling still recover missed events. Only event-producing tRPC mutations
hint dispatch. Scheduled invocations await every independent lane before rejecting.

Legacy admission checks exact receipts before rejecting fresh work. Historical
readers and reconciliation remain. Strict Workflow keys omit scan-only status.
Known usage settles provider-free with original operation identities.

Migrations 0028 and 0029 add nullable attempt timestamps to canonical discoveries
and legacy research items. Rotation is independent of execution dispatch and
successful accounting, so a failing oldest item cannot monopolize a bounded batch.
Existing ledgers remain the accounting authority. No backfill, new index or
destructive migration is introduced; each reservation adds one bounded bulk update.
Canonical batches of 2 and 7 rows use one SELECT plus one UPDATE. Live scan drain
and retirement remain outstanding.

## Local test configuration

`PLAYWRIGHT_WORKER_ENV=production|staging` selects the built Worker preview.
Build the matching environment first; both builds replace `.open-next`.

The explicit preview env file excludes developer `.dev.vars` and default dotenv
files. Playwright supplies loopback auth/database and disables actual inference/
research providers. These tests establish UI/transport regression, not provider
acceptance. Staging CI runs them before migration/deployment.

Hosted acceptance uses `/Users/rishit/Downloads/podcast.mp4` (AAC, 310.54 seconds,
5,026,570 bytes) through the authenticated recording flow. Existing fixture-specific
Summary assertions cannot be reused for arbitrary podcast content.

## Evidence ledger

- Locked dependency installation passed; `bun.lock` preserved.
- Node 24.23.0, Bun 1.4.0, PostgreSQL 17.12; four dedicated test databases.
- Existing module-checker fixture, extended for default imports/re-exports: passed.
- Actual ESLint parser probe: default API/named type accepted; missing default and
  wildcard export rejected.
- Session repository focused suite: 33 passed.
- Summary repository/query suites: 35/6 passed.
- Transcript correction/filtered-evidence suites: 24/2 passed.
- Ask focused DB/native-runtime/composition checks: 52/25/1 passed.
- Activity/canonical research/legacy research suites: 9/16/18 passed.
- Auth transport suite after module integration: 54 passed.
- Scheduler sibling-settlement handler regression: passed.
- Independent A correctness review: no confirmed outstanding blocker. Standards
  findings resolved by moving the Ask runtime adapter into its domain and exposing
  the history responsibility explicitly.
- Independent integrated B review findings are resolved; local gates are recorded below.
- B review fixes: sequence-aware preparation restores cache continuity after a
  completed fallback; definite pre-commit legacy admission rejection no longer
  blocks independent writes. Correctness re-review closed both findings.
- Removed the unused history-cache forwarding module and redundant Activity cursor
  set. Receipt schemas use their sibling record owner rather than their own barrel.
- All seven TypeScript targets passed. Installed Wrangler resolution confirmed
  disabled providers/local URLs for both preview variants.
- Integrated database gate: **876 passed across 92 suites**, no failures, including
  migrations 0028/0029. Integrated auth: **54 passed**.
- Initial Worker gate: 348 passed, 2 failed, 15 cancelled/timeouts, 1 opt-in live
  transport skipped. Isolated retries of conversation recovery (2), runtime
  synthesis (3), and output/socket (5) passed without changing assertions/timeouts.
  Native timing retries subsequently passed unchanged in a quiet window; retained
  latest native evidence is 26/26, plus 8 focused legacy/research runtime cases.
  The original concurrent command failed; all its failing cases now have passing
  targeted evidence.
- Final `bun run check`: passed formatting, generated types, boundaries/fixture,
  zero-warning ESLint and all seven TypeScript targets. An earlier lint crash
  during concurrent edits and load-sensitive module-fixture timeouts did not
  reproduce on this stable sequential run.
- Production Worker build and packaging dry-run: passed. Initial browser startup
  required a password-bearing loopback Hyperdrive test URL; corrected the local
  invocation without changing application configuration. Production browser suite:
  242 passed, 3 failed, 1 skipped. Its Activity trace showed page one returned after the controlled
  clock advance, leaving query notifications paused; the fixture now resumes the
  clock after asserting healthy renewal. All catch-up assertions remain; focused
  Activity rerun passed. Summary account switching now explicitly handles the
  new-scope missing note and asserts rendered account/sidebar identity rather than
  an absent workspace label; its focused rerun passed with late-read isolation
  assertions retained. WebKit direct-link reload interrupted same-origin RSC
  prefetches; the fixture now drains initial network work before reloading.
  Chromium and WebKit focused reload checks passed with page-error enforcement
  retained. All three original browser failures now have passing targeted evidence.
  The skip is Markdown export, disabled by its build-time feature flag.
- Staging Worker build and packaging dry-run: passed. Full staging-preview browser
  suite: **245 passed, zero failures, one Markdown-export feature-flag skip**
  against the matching built Worker with providers disabled.
- Hosted acceptance: pending authorized delivery and real-provider execution.
- Commit, push and deployment: not performed.

## Staging handoff

The local candidate is on `fix/database-domain-performance`. Final browser-fixture
ESLint, formatting and browser TypeScript checks passed after the corrections.
After commit/push/deployment authorization, dispatch `.github/workflows/staging.yml`
against the selected candidate ref. It checks the pinned SHA, applies additive
migrations 0028/0029, deploys the checked bundle and records the Worker version and
health result. Record those identifiers before the podcast acceptance journey.

This candidate does not complete broader Summary/research citation batching,
Summary pin-context rebuild optimization, or legacy scan/outbox retirement.
Retirement still requires live drain and external-consumer evidence. Hosted
latency, real-provider semantics, usage settlement and telemetry delivery remain
acceptance work; the local query-count and browser evidence does not establish them.
