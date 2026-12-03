# Testing

Run the checks that exercise the changed behavior. Use Node 24 and the locked
Bun version to match [CI](../../.github/workflows/ci.yml).

| Command                                                     | What it exercises                                                                                                 |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `bun run check`                                             | The combined CI gate: format, generate types once, then check imports, lint, and types.                           |
| `bun run lint:modules`                                      | Resolved module boundaries and runtime dependency cycles, including stale legacy exceptions.                      |
| `bun run format:check`, `bun run lint`, `bun run typecheck` | Formatting, lint, and types across the app, Worker, tools, and test projects.                                     |
| `bun run test:auth`                                         | Supabase auth/session boundaries, transport and procedure behavior.                                               |
| `bun run test:db`                                           | PostgreSQL transactions, migrations, authorization, concurrency and recovery, plus domain and client-state tests. |
| `bun run test:worker`                                       | Worker, Durable Object and Workflow behavior, including runtime and telemetry fixtures.                           |
| `bun run build:worker`, `bun run deploy:check`              | OpenNext build and production Worker packaging dry run.                                                           |
| `bun run test:e2e`                                          | Browser journeys against that built local Worker.                                                                 |

Database tests use a dedicated empty UTF-8 PostgreSQL database with a `test`
name segment and a role permitted to apply migrations. The schema uses Unicode
normalization, which PostgreSQL does not support in a `SQL_ASCII` database.
Set `TEST_DATABASE_URL`; the [fixture](../../tests/db/README.md) never falls
back to `DATABASE_URL`.
Use Postgres 17 for CI parity. Some Worker cases also use isolated Postgres
when the test URL is available; look at skips when interpreting coverage.
Name suites `*.test.ts` anywhere under `tests/db/`. The database runner executes
them serially in separate processes so each suite can own fixture setup and cleanup.

For query performance changes, measure query counts at the caller across
representative page or batch sizes. Use the same parameterized SQL the repository
executes for plan checks, with normal planner settings and current statistics.
The local plan is evidence for the fixture and its selectivity; CI should assert
stable properties such as bounded round trips and correct results.

For a substantive change, ask OpenCode to launch `standards-reviewer` and
`correctness-reviewer` independently on the same diff. Hand the integrated
candidate to `test-agent` with the checks to run and ownership of any shared test
resources. The review and reporting rules live in [AGENTS.md](../../AGENTS.md).

For browser tests, first build the Worker and install Chromium and WebKit with
`bunx --no-install playwright install chromium webkit`. The
[Playwright configuration](../../playwright.config.ts) launches its own local
production-configured Workerd preview (port 8788 by default). Chromium runs
the main suite; WebKit covers shell and upload compatibility. Many journeys
use controlled API fixtures. Failure artifacts include traces, screenshots,
and video as configured.

Hosted acceptance is a separate check on an identified deployed commit.
Exercise the requested user journey with real authentication, persistence,
background execution and the required providers. Confirm the saved result
after reload, citation/evidence and playback where applicable, recovery,
notifications, telemetry delivery, and usage receipts. An unavailable required
provider or missing spending authorization blocks that part of acceptance.
For examples of checks that exposed issues beyond green local suites and
health probes, see the [Workflow recovery notes](../2026-11-30-workflow-evidence-and-recovery.md).
