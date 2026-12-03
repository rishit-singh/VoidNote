# Summary workflow

A recording Summary is a saved, cited analysis of one transcript revision. The
note's [Summary panel](../../src/components/summary/SummaryPanel.tsx) can show the
latest attempt separately from the latest useful saved result and lets readers
open earlier versions with their own evidence. Opening the panel reads existing
state; starting a job is a separate action.

```mermaid
flowchart LR
    Manual["Generate Summary"] --> Job["Postgres: accepted Summary job"]
    Transcript["transcript.ready or transcript.corrected"] -->|"async event delivery"| Auto["Automatic Summary subscriber"]
    Auto --> Job
    Job -->|"async dispatch"| Snapshot["Pin exact source and private R2 context"]
    Snapshot --> Think["SummaryAgent and SummaryWorkflow"]
    Think --> Publish["Commit cited Summary, research manifest, and summary.published"]
    Publish --> View["Saved Summary and version history"]
    Publish -->|"async event delivery"| Admission["Automatic Research subscriber"]
    Admission --> Ledger["Persist exact Research assignments"]
    Ledger --> Runs["Admit eligible Research runs"]
```

## Admission, context, and publication

Manual requests enter `summaries.request` in the [tRPC router](../../src/server/trpc/router.ts).
The `automatic-summary-v1` subscriber uses the event ID as its command ID and
supplies the exact transcript run and generation, when automatic admission is
enabled. Both converge on [`createAnalysisRepository.request`](../../src/db/analysis/repository.ts).
The accepted job pins the source and Summary policy. An immediate runtime
notification is a hint; [`dispatchSummaryOutbox`](../../src/ai/summary/dispatch.ts)
recovers dispatch, terminal divergence, and cancellation cleanup from persisted
state.

[`prepareSummaryContext`](../../src/ai/summary/service.ts) writes an authorized,
bounded snapshot to private R2 and pins its reference and checksum in Postgres.
[`SummaryWorkflow`](../../src/ai/summary/workflow.ts) loads that policy and
reference, prepares the prompt, calls `step.prompt` through
[`SummaryAgent`](../../src/ai/summary/agent.ts), and publishes through
`publishSummary`. Model input is a compact projection; authoritative citations
are resolved to literal excerpts from the pinned snapshot. If the source changes
before publication, the job cannot present its output as current.

[`interpretSummaryPublication`](../../src/ai/summary/output.ts) selects the
writer from the job's prompt pin. The current `summary-v14` writer keeps core
evidence strict, isolates invalid optional actions, and validates the separate
`summary-research-v2` inventory. [`collectSubjectRows`](../../src/ai/summary/research-subjects.ts)
distinguishes who spoke from whom a claim describes. A cited speaker assignment
can support a self-reference; identifying a third party takes separate evidence.
Claims that need clarification stay visible without authorizing personal
Research. `createAnalysisRepository.publish` commits the Summary version,
manifest, job success, and `summary.published` together, after revalidating
source and profile revisions.

## From Summary to Research

[`admitSummaryResearch`](../../src/db/research/summary-admission.ts) performs no
provider work. It reauthorizes the publication actor, checks the exact current
Summary, and stores the coverage, person, claim, and assignment rows. The
assignment pins its command ID, payload, and policy; retry uses the saved
assignment. Person-scoped claims retain secondary subjects and are batched by a
deterministic primary person. Explicit entity claims can become note-scoped runs.
Mentioning a person alone does not start Research. Run acceptance and the
assignment acknowledgement share a transaction.

The [`SummaryResearchStatus` panel](../../src/components/summary/SummaryResearchStatus.tsx)
reads the admission ledger for the displayed Summary version. That ledger shows
coverage and admission, including blocked and unresolved targets. Once a run is
admitted, diagnosis and final evidence belong to the canonical run and its
[Research and profile views](research-workflow.md). Historical Summary reads
remain distinct from the live-source checks needed for new work.

## Ask conversation summaries

Conversation summaries are a separate read model for Ask history. The scheduled
[`reconcileConversationSummaries`](../../src/ai/conversation-summaries/dispatch.ts)
can admit an idle thread once it has enough new messages and no queued or running
turn. [`enqueueIdle`](../../src/db/conversation-summaries/repository.ts) pins a
bounded message snapshot with explicit message references. The
[`ConversationSummaryWorkflow`](../../src/ai/conversation-summaries/workflow.ts)
uses a single-attempt generation step with a durable inference reservation;
reconciliation can recover known usage or publication without generating again.
Ask uses a succeeded summary only for covered message IDs, retaining uncovered
history and, under the current grounded contract, prior user messages verbatim.
The separate enable switch is off in the committed staging configuration.
Conversation summaries do not emit `summary.published` or create Research or
memory.

Useful regression entry points: [source fencing and automatic admission](../../tests/db/analysis-repository.test.ts),
[pinned output contracts](../../tests/db/summary-output.test.ts), and
[conversation-summary recovery](../../tests/worker/conversation-summary-runtime.test.ts).
