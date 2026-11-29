# CI execution and delivery

## Baseline and goal

The `8d7a8ef` staging run took 6m 4s: lint 70s, types 47s, Worker tests 76s,
database tests 70s, build 34s, and deployment 20s. Production's browser suite
then took 11.8m with 35 failures; it did not deploy.

The parallel graph removes the serial wait before building. It does not hide
browser failures, change test coverage, or establish a new measured release
time until the workflow runs on GitHub.

## One orchestration workflow

```text
commit ── static: format → type generation → types → lint ──────┐
       ├─ Worker tests → auth tests ───────────────────────────┤
       ├─ isolated Postgres → serial database suites ──────────┤
       ├─ staging build → packaging → artifact ────────────────┼─ staging delivery
       └─ production build → packaging → browser → artifact ───┴─ production delivery
```

Each deployment requires the shared checks and its own environment's artifact.
Staging does not wait for production browser checks. Production waits for every
required check, including the browser suite. The existing required-check name,
`Checks, Postgres invariants and Cloudflare preview`, remains an aggregate gate
and fails when a required prerequisite fails, is cancelled, or unexpectedly skips.

| Event                | Checks/builds                                | Delivery                             |
| -------------------- | -------------------------------------------- | ------------------------------------ |
| Pull request         | Shared checks + production build/browser     | None                                 |
| Push to `staging/**` | Shared checks + staging build                | Staging                              |
| Push to `main`       | Shared checks once + both environment builds | Each environment after its own gates |
| Manual dispatch      | Shared checks + both environment builds      | None                                 |

No global workflow queue holds checks behind another release. Check jobs cancel
obsolete work for the same event/ref; deployment jobs serialize per environment
without cancelling an active deployment. A fresh branch-head check before remote
writes prevents a queued obsolete commit from deploying. As with the existing
pipeline, a push after that check can briefly supersede an in-progress release;
the next eligible release follows it.

## Artifact and privilege boundary

Build/browser jobs receive no deployment credentials. Builds use their explicit
Wrangler environment. The build output is archived with hidden files intact and
environment/commit metadata; caches are never deployment artifacts.

The deployment workflow receives secrets only after its caller's gates pass.
It restores and verifies the requested artifact for the current run, SHA, and
environment, and deploys it without running the application build again.
Production remains push-to-main only. Staging uses its existing protected GitHub
environment and staging-only database secret.

Staging migrations remain before staging deployment. Production migration
authorization/application remains a separate prerequisite; this change does not
introduce automatic production database writes or alter feature flags.

## Caches and local commands

- The shared setup action pins Node 24 and Bun 1.4 and installs frozen dependencies.
  Only Bun's download cache is restored, not an authoritative `node_modules`.
- TypeScript incremental state has one file per project. Its cache is scoped by
  lockfile and TypeScript configuration; the compiler still validates current
  source and generated declarations.
- Next build caches are environment-specific. They accelerate a real build;
  artifact production is never skipped because a cache exists.
- Type-aware ESLint runs uncached: a changed imported type can invalidate an
  unchanged consumer, which a file-content-only lint cache would miss.

`bun run lint` and `bun run typecheck` still generate their own prerequisites for
local use. CI invokes `types:generate` once, then `typecheck:generated` and
`lint:generated` in the same checkout. The generated variants require those
declarations to exist first.

Browser concurrency, retries, timeouts and assertions remain unchanged. Diagnose
the existing failed browser scenarios separately before measuring a healthy
suite or choosing sharding.

## Verification and rollout

Validate YAML/expressions with actionlint, format the workflows, exercise the
generated command split, and inspect the environment/SHA checks around artifact
handoff. A checks-only dispatch on the change branch must demonstrate that the
lanes start independently and both deployment jobs skip.

After integration, capture job start/end times and delivery receipts for an
authorized push. Compare critical-path wall time with the baseline rather than
adding job durations; parallelism may trade additional runner minutes for faster
feedback. Known browser failures remain a production release blocker.
