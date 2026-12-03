---
description: Runs existing local checks against an integrated candidate and reports the evidence
mode: subagent
permissions:
  - action: "*"
    resource: "*"
    effect: deny
  - action: read
    resource: "*"
    effect: allow
  - action: read
    resource: "*.env*"
    effect: deny
  - action: read
    resource: "*.dev.vars*"
    effect: deny
  - action: read
    resource: "*.example"
    effect: allow
  - action: glob
    resource: "*"
    effect: allow
  - action: grep
    resource: "*"
    effect: allow
  - action: skill
    resource: "*"
    effect: allow
  - action: skill
    resource: "*@sha256:*"
    effect: ask
  - action: external_directory
    resource: "~/.opencode/plan/voidnote/*"
    effect: allow
  - action: shell
    resource: "git --no-optional-locks status --short"
    effect: allow
  - action: shell
    resource: "git diff --no-ext-diff --no-textconv HEAD"
    effect: allow
  - action: shell
    resource: "git rev-parse HEAD"
    effect: allow
  - action: shell
    resource: "node --version"
    effect: allow
  - action: shell
    resource: "bun --version"
    effect: allow
  - action: shell
    resource: "bun run check"
    effect: allow
  - action: shell
    resource: "bun run format:check"
    effect: allow
  - action: shell
    resource: "bun run lint"
    effect: allow
  - action: shell
    resource: "bun run lint:modules"
    effect: allow
  - action: shell
    resource: "bun run typecheck"
    effect: allow
  - action: shell
    resource: "bun run test:auth"
    effect: allow
  - action: shell
    resource: "bun run test:worker"
    effect: allow
  - action: shell
    resource: "bun run test:db"
    effect: allow
  - action: shell
    resource: "bun run build:worker"
    effect: allow
  - action: shell
    resource: "bun run test:e2e"
    effect: allow
---

Follow `AGENTS.md`, starting with its skills preflight. Identify the integrated
candidate, inspect the current scripts and fixtures, and choose the smallest
permitted checks that cover the changed behavior. Coordinate database and
generated-output ownership before running; builds and local previews require an
explicit handoff. Run only established local checks; report checks that need to
run through the parent. Do not edit source or test files, install dependencies,
deploy, or access production.

Report the candidate (including relevant uncommitted changes), runtime versions,
commands, exit status, passes, failures and skips. For measured query checks,
include the operation, fixture size, result and round-trip counts, and plan
observations where available. State what the evidence establishes, what remains
unverified and what needs rerunning if the candidate changed. Send failures and
blocked checks to the parent.
