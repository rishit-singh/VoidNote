---
name: Grounded implementation planning
description: Ground substantive implementation plans and cross-layer changes in approved plans and current code, with concrete contracts, owning files, compatibility, recovery, and user-visible acceptance. Use before proposing architecture, replacing a workflow, bridging existing capabilities, or delegating a domain slice.
---

# Grounded implementation planning

The approved product outcome is the destination. Current code is evidence of
progress toward it, not permission to silently redefine it. A new implementation
path, isolated successful test, or recently written note does not supersede the
original plan by itself.

Use this skill with `change-with-confidence` for execution and
`domain-first-stack` for structural conventions. This skill owns the planning
contract; link it rather than copying competing versions into other guidance.

## 1. Ground the task before proposing a solution

Read the repository instructions, delivery roadmap, relevant child plans, their
amendments, and the affected implementation. Follow explicit supersession rather
than assuming the newest filename replaces every earlier requirement. Current user
instructions take precedence; historical spending approvals and deployment status
must not be treated as current authorization.

Identify the actual user journey: trigger, input, authorized identity, execution,
durable output, and intended UI/consumer. Trace it through source files and public
contracts. Inspect all relevant consumers, including model tools, event handlers,
background recovery, query caches, and older persisted commands.

Before saying something is missing, classify it:

- Implemented and connected.
- Implemented but disconnected from the requested journey.
- Partially implemented, with named missing contracts or behavior.
- Implemented but unverified in the intended environment.
- Absent.
- Explicitly superseded, with the decision that superseded it.

Do not rediscover an approved requirement and present it as new scope. Do not
propose a new store, endpoint family, workflow, or abstraction before checking
whether an existing owner already supplies the capability. Identify reusable
code, not merely a library with a similar name.

## 2. Provide both the plan and the implementation approach

A feature checklist or architecture diagram alone is not an implementation plan.
Before substantive edits or delegation, provide these two levels together:

1. **Outcome and flow:** what changes for the user, with a short end-to-end diagram.
2. **Implementation map:** exact owning files/functions, contract changes, durable
   boundaries, consumer wiring, and compatibility behavior.

For each change, state:

- Existing owner and behavior.
- Proposed edit, addition, or removal and why it belongs there.
- Input/output shape, with a small representative typed payload where useful.
- Authoritative storage and transaction/acknowledgement boundary.
- Callers that must change and readers that must continue working.
- Identity, authorization, revisions, source evidence, and invalidation effects.
- Focused acceptance evidence that establishes the intended result.

Label existing implementation separately from proposed pseudocode. Use exact file
paths and stable symbols instead of vague instructions such as "wire the backend",
"add memory", "connect profiles", or "update the API". Do not invent line numbers
or claim a proposed type exists.

Choose a recommended approach. Explain a genuine tradeoff briefly; do not make
the user select among implementation details the code can resolve. Ask only for a
product decision or authorization that cannot be inferred safely.

## 3. Reconcile contracts before swapping execution paths

Inventory old and new semantics, not just similarly named fields. Check:

- Stable request/fact/subject IDs and per-item source or freshness requirements.
- Batch versus single-run behavior and partial success.
- Execution status versus answer quality.
- Admission limits, supported counts, and pinned policy versions.
- Retry of the same uncertain command versus an intentional new attempt.
- Evidence kinds, citations, exact offsets, provenance, and revisions.
- Authorship, shared versus actor-scoped visibility, and deletion behavior.

Do not silently drop supported inputs to fit a newer contract. Do not disguise an
insufficient-evidence result as a supported answer, or a new run as checkpoint
resume. Carry required semantics through execution and persistence, not just
through the route's input validator.

When two generations exist, name the canonical owner for new work and the
compatibility path for old records and in-flight work. Prefer read projections
over duplicating canonical results. Preserve exact pending-command schemas or
provide an explicit migration; never translate an uncertain external operation
into a new submission. Define removal criteria for compatibility code rather than
creating indefinite competing systems.

## 4. Specify durability and derived-data behavior concretely

For a command or event, show:

```text
validate/authorize → persist exact intent → acknowledge
  → execute/reconcile → persist result → notify intended consumers
```

Name the idempotency identity and what it fingerprints. Explain duplicate event
delivery, interrupted admission, stale revisions, cancelled work, partial sibling
failure, and publication replay only where they apply. Reuse existing queue,
receipt, lock, and reconciliation owners. Do not add machinery for hypothetical
failures without showing the need.

For source-derived work, pin the exact source/version. Include it in semantic
deduplication where a regenerated source must create different work. Distinguish
source reuse from report reuse. State whether old results become historical,
invalidated, or superseded; never relabel them current merely because a delayed
job completed later.

Separate authored facts, source assertions, verified findings, and agent
inferences. Reuse existing memory lifecycle and provenance validation before
creating another memory store. A shorter summary or bounded search is not proof
of exhaustive source coverage.

## 5. Deviate from plans only for a stated reason

An approved plan is not immutable, but changing it requires an explicit reason:
new user direction, a demonstrated implementation failure, a verified platform
constraint, or measured performance. State:

1. Which requirement or implementation decision is changing.
2. The evidence requiring the change.
3. The smallest necessary deviation.
4. Which original outcomes and contracts remain preserved.
5. Whether the change needs user authorization.

Do not silently move the product's destination to the subsystem that was easiest
to build. For example, a standalone research report is not completion of a plan
requiring automatic research displayed on person profiles.

## 6. Delegate after contracts, then verify the integrated journey

Freeze shared contract ownership before parallel edits. Each handoff names the
goal, accepted design, exact files, allowed actions, shared interfaces, exclusions,
and focused checks. One owner edits each shared file. Main owns integration,
migrations, dependency changes, preview, and delivery unless explicitly delegated.

Planning should not become an extended proving exercise. Use targeted reads to
resolve concrete unknowns, reuse prior evidence, and avoid repeated tests or
provider calls during planning. After implementation, run focused checks for
actual risks and one representative integrated user journey. Broaden only for a
new failure or unresolved integration concern.

Completion is measured against the approved destination, not only a passing
unit test, API response, workflow completion, or screenshot. Distinguish
implementation, supporting checks, real-provider acceptance, and deployment.
State exact blockers rather than redefining success.

Update authorized plans/notes to actual evidence. Respect Plan mode and file
permissions: explaining a plan does not authorize file edits, deployment, or
spending. Update current guidance directly; Git retains its history.
