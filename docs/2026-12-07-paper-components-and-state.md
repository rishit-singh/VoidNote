# Paper components and state — implementation evidence

This note records implementation evidence for the first delivery increment of
the comprehensive plan at
`/Users/rishit/.opencode/plan/voidnote/2026-12-07-paper-components-and-state.md`.
The plan remains authoritative for full design measurements, owners, later DTO
cuts, delegation, and delivery authorization. This is a concise, self-contained
PR record; planned work is not completed evidence.

## Baseline

The reviewed worktree was at `42a41b00323823812555cfd20bf6bfa3b3f62660`,
the approved staging base. The plan records successful staging reads on
December 7 and the following measurements; those reads did not verify new
recording or provider work. Paper was initially unavailable during integration,
then reopened; its design token hash remained exactly
`811c9dc5`, so the measured reference did not change.
Reference: [Paper VoidNote, page p-1-0](https://app.paper.design/file/01M6FXDSYDMX5DB6MCK4KMY33J/p-1-0).

| Component/state                | Paper                                                  | Recorded staging baseline                    |
| ------------------------------ | ------------------------------------------------------ | -------------------------------------------- |
| Desktop rail                   | 224px                                                  | Matches                                      |
| Home search / mobile note row  | 800×46px / 93px                                        | 630×46px / 86px minimum                      |
| Note lane / expanded lane      | 800px / 1104px                                         | Outer lane matches                           |
| Summary / gap / Ask            | 640px / 40px / 424px                                   | Chat about 512px; gap 24px                   |
| Mobile ready dock              | Full width, 76px                                       | 342×68px inset                               |
| Profile directory / search     | 278px / 229×40px                                       | Matches                                      |
| Profile reading lane           | 762px                                                  | 747px after scrollbar                        |
| Mobile Ask / research sheet    | 400px minimum above player / 469px populated reference | 717px modal covers player / 489px empty form |
| Mobile navigation              | 52px excluding device chrome                           | 56px plus safe area                          |
| Settings icon / reduced motion | 16px sliders, 1.2px stroke / no sheet motion           | Radix gear / 150ms entrance remains          |

At 1024px Activity overlapped New note by 118×12px. Home had nested outer
and note-list scrolling. States must be compared like-for-like: live capture is
not saved playback; saved empty note is not an unsaved draft; empty Ask is not
a populated conversation. Phone status/home bars are canvas scaffolding.
Detailed transcript/research mapping is in
[component-mapping.md](../.opencode/skills/paper-ui-reconciliation/component-mapping.md).

## Intended contracts and review concerns

- Keep Tailwind 3 and installed Radix/shadcn components. Existing owners include
  CVA variants in `button.tsx` and `input.tsx`, a line Tabs variant, centered/
  zooming Dialog content, and Field, Alert, Empty, and ScrollArea primitives.
  Extend these owners rather than adding parallel primitives or one-call wrappers.
- Multi-file domain modules expose `index.ts`; consumers use public entry points
  and internal files import siblings. Enforced policy and named legacy
  exceptions are in [`scripts/module-boundary-policy.ts`](../scripts/module-boundary-policy.ts);
  `bun run lint:modules` runs the check. No YOL-specific guide was found in
  repository Markdown; use existing project guidance, not a new policy.
- Remote data stays with query/cache owners; durable drafts/commands and capture
  stay with existing local-state owners; transient presentation stays in
  components. Do not add another player, pending store, query cache, or event bus.
- Save presentation must distinguish dirty, sending, accepted receipt,
  uncertainty, rejection/conflict, and saved baseline. Preserve exact command
  identity/payload and newer edits; successful receipt must not wait for refresh.
- Summary citation playback must use the Summary-pinned snapshot, preserve
  authorization/deletion checks, and omit passage text from the compact
  projection. Never resolve against a newer transcript.
- First-increment scope combines visual work with citation projection and
  save-state behavior. Track their contract and focused evidence separately from
  screenshot parity. Later profile research/Ask/shell DTO work is a separate
  increment and must not be silently pulled into this PR.
- Keep the durable research command owner mounted while work may execute.
  Layout tabs/disclosures must not unmount command ownership merely to defer
  reads. Preserve source identity, timestamps, stale/failure state, and
  authorship boundaries.

## Delivery and verification ledger

Local source checks, build/package, and affected Chromium/installed-Chrome runs
passed. The original browser gate exposed test-boundary failures; the
[PR follow-up](#pr-21-ci-follow-up) records their fixes and subsequent checks.
Hosted product acceptance is separate.

| Area                           | Intended outcome                                                                                                                                  | Candidate status                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Shared primitives, shell, Home | Paper-aligned geometry/type/icon/sheet behavior; no 1024px Activity collision; search, paging, drafts, capture survive navigation                 | Implemented; affected Chromium and installed-Chrome checks passed                                              |
| Note, Ask, player              | Stable Ask host across resize; accessible nonmodal companion and focus/close behavior; one player/capture owner; no fabricated waveform/time/rate | Implemented; affected Chromium and installed-Chrome checks passed                                              |
| Profiles, research, Settings   | Preserve authored fields and findings provenance/order; retain keyed questions, exact retry, and existing local settings persistence              | Implemented; fixture-backed browser checks passed                                                              |
| Summary citation projection    | Authorized bounded pinned-snapshot playback projection; full-evidence contract remains compatible                                                 | Auth, isolated DB, and fixture-backed citation playback checks passed                                          |
| Save status                    | Accurate projection from existing edit/receipt state; no second store or refresh-blocked acknowledgement                                          | Typecheck issue fixed by moving pure projection to `src/stores/save-status.ts`; focused test and ESLint passed |
| Integrated checks              | Format, boundaries, lint, type, focused worker/auth/DB suites, Worker build/package, built-preview browser tests                                  | Browser gate follow-up documented below; affected reruns passed, remote CI pending                             |
| Visual/interaction comparison  | Chromium built Worker preview at desktop/mobile/intermediate sizes; keyboard, short viewport, reduced motion, empty/error states                  | Final affected Chromium 53/53 and installed Chrome 10/10 passed                                                |
| Product acceptance / delivery  | Real capture/storage/provider and hosted acceptance are separate; no new paid provider action authorized                                          | Not established                                                                                                |

Reported local evidence (integrator): Node `24.23.0`, Bun `1.4.0`, locked
install; worker tests 356 passed / 3 skipped (359 total); auth 54 passed,
including new `citationIndex` transport checks; isolated PostgreSQL 17 database
in container `voidnote-paper-test` on port `55437` (database `voidnote_test`),
with 857 database tests passed across 89 suites and no failures/skips;
production Worker build and packaging dry-run passed. `bun run check` passed
after a formatting correction, including type generation, module boundaries,
lint and all `typecheck:source` projects. An initial typecheck found save-status
importing a browser notes module from Worker tests; the pure projection was
moved to `src/stores/save-status.ts`, after which typecheck and focused
ESLint/save-status test passed.

### Repository gate and environment facts

- CI uses Node 24, Bun 1.4.0, frozen install and Postgres 17. It runs
  `bun run check`, `test:worker`, `test:db`, `test:auth`, Worker build,
  packaging dry run, then `test:e2e`. PR CI is checks-only; a Staging dispatch
  can migrate/deploy and is not a way to obtain check results.
- Playwright serves the built Worker through local Wrangler/workerd at
  `127.0.0.1:8788` by default (`PLAYWRIGHT_PORT` can select another valid
  port). `build:worker` must run first; an arbitrary Next dev server is not
  accepted, and Playwright will not reuse an existing server. Chromium covers
  the suite; WebKit is limited to `upload-compatibility.spec.ts` and
  `shell.spec.ts`. Browser binaries/system dependencies must be installed
  (CI installs Chromium and WebKit).
- `test:db` serially starts each `tests/db/**/*.test.ts` in its own process
  using `process.execPath` from the Bun runner (the test processes are Bun,
  not Node). Each suite requires `TEST_DATABASE_URL` for a dedicated empty
  database whose name contains `test`; it verifies emptiness and auth-schema
  ownership before migrations, takes an advisory lock, and only tears down
  objects it created. Never use application data or share the test database
  concurrently. For this integrated run the isolated PostgreSQL 17 container
  was `voidnote-paper-test`, published on port `55437`, with database
  `voidnote_test`.
- Chrome MCP could not be used because another MCP session owns its profile.
  The active visual/interaction checks use the dedicated installed-Chrome
  Playwright channel instead. A Chrome MCP limitation is not browser acceptance
  evidence.

## Integration review findings

1. Independent standards and correctness reviews reported no confirmed
   actionable findings. These were source-only reviews, not browser acceptance.
2. Citation projection and save-state semantics are non-visual contracts in a
   UI-heavy increment; transport/type/isolated DB and fixture-backed browser
   evidence exists, while hosted acceptance remains pending.
3. The later DTO increment has receipt visibility, authorization, pagination,
   and query-count requirements. First-increment layout work does not establish
   it as delivered.
4. Built-preview browser tests establish local Worker/UI behavior only, not
   authenticated hosted acceptance, real recording/provider semantics, or
   deployment. Report those evidence categories separately.

### Browser comparison evidence and remaining work

The latest full browser rerun reported 241 passed, 3 failed, and 1 skipped.
Two stale Ask expectations were corrected: at short heights bottom-follow
anchoring need not preserve the same `scrollTop`, and the accessible control is
“Close Ask” rather than the former Dialog “Close”. The remaining failure is
the known baseline WebKit direct-note reload error naming `/my-profile?_rsc`:
independent trace review confirms a Next prefetch-cancelled/reload
sequence, but exact URL attribution is uncertain and no product fix is
established. The assertion remains enabled. The prior upload subscription
error did not recur.

After rebuilding the final ready-state centering and below-1200px note-lane
adjustments, all 53 affected Chromium tests passed (`assistant-layout`,
`assistant`, `workspace-layout`, and `shell`). The final installed-Chrome run
passed all 10 selected tests: Home desktop/mobile, navigation at
1440/1024/390, the research dialog with reduced motion, desktop/mobile Ask,
and reading-anchor preservation through 1199/1200px. A further three-test
installed-Chrome run saved the final desktop/mobile/short-height Ask frames.
Screenshots showed no Activity overlap at Home 1024px, aligned Home geometry,
mobile Settings, desktop Profile, and the centered mobile ready state.

Comparison targets were desktop Home 64px top inset / 28px gap, mobile Home
20px / 24px, 800px search width and 93px rows. Mobile Ask targets the 390px
reference width, constrained to available height on shorter screens, with
full-bleed layout and 24px inner inset. Preserve app-only controls, overview,
and recovery. Final format, lint/module boundaries, all source TypeScript
projects, production Worker build, and packaging dry run passed. The last
test-only change records screenshots; its formatting and execution passed.

Visual artifacts remain local under `.wrangler/paper-chrome-results/` and
`.wrangler/paper-ask-screenshots/`. Short-height layout tests approximate
keyboard pressure; they do not establish real mobile virtual-keyboard behavior.
No new authenticated hosted capture/storage/provider/telemetry acceptance or
paid-provider action was performed. The PR was opened as draft for the WebKit
gate; merge and deployment are separate.

The error audit heuristic was run. Its candidates were existing catches not
changed by this slice; this heuristic does not establish semantic correctness
of all error handling.

### PR #21 CI follow-up

The initial CI run `47794239727` passed source checks, worker/auth/database
tests, build, and packaging. Its browser gate reported 242 passed, 2 failed,
and 1 skipped:

- The committed-upload recovery fixture omitted a legitimate GET of the ready
  recording's audio. It now serves the actual Ogg fixture bytes only for the
  matching ready recording/workspace/note. Exact retry metadata, upload bytes,
  submission counts, and unexpected-request assertions remain intact.
- The direct-link reload test interrupted Next's prefetch queue. Diagnostics
  showed four canceled requests releasing the scheduler's four connection
  slots; a fifth prefetch started during reload, before pagehide. WebKit logged
  an access-control diagnostic that Playwright surfaced as `pageerror`, with
  no native error or unhandled-rejection event. The test now waits, with a
  10-second bound, for background transport to settle after asserting the title
  and before reload. This verifies **settled server-state restoration**, not
  reload during prefetch. The shared error collector and all assertions remain
  unchanged; no transport-error filter or product prefetch change was added.

The upload tests also settle unrelated reads/subscription attempts after the
lost-response assertions establish uncertainty and before document restart.
This avoids WebKit's equivalent navigation-time subscription diagnostic without
changing exact-retry behavior.

Focused verification: all 12 Chromium/WebKit upload-compatibility checks passed,
and the WebKit direct-link/reload check passed three consecutive runs.
Independent correctness review found no confirmed source issues.

A follow-up full local run reported 235 passed, 9 failed, and 1 skipped. Seven
Chromium failures included startup/read and teardown timeouts (one truncated
trace); two WebKit cases hit the subscription diagnostic before the upload
settling change. All nine failed cases then passed in an 11-test focused run
using CI's single-worker setting. This does not retroactively make the full
two-worker run green or establish the cause of the Chromium timeouts.
`bun run check` passed, and focused ESLint passed after the final test change.
The complete 12-test upload-compatibility suite also passed again after that
change using CI's single-worker setting.
No database path or production code changed. Remote CI confirmation is pending.
