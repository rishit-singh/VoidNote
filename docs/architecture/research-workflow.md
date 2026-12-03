# Research workflow

Research checks a saved question against public evidence. A canonical run has
its own report; person-scoped findings can also appear under the relevant
profile and become eligible for actor-scoped memory. These are different views
and effects of the same evidence.

## Starting and following a run

- From a profile, [`ContactResearchPanel`](../../src/components/research/ContactResearchPanel.tsx)
  accepts specific fact questions and supplied public URLs. The browser saves
  the exact command before [`runResearchCommand`](../../src/queries/research.ts)
  sends it to `researchRuns.request`. The command carries the selected person
  and expected revisions; an uncertain response replays the same command.
- A [published Summary](summary-workflow.md#from-summary-to-research) can admit
  runs from persisted claim assignments. The public
  [`researchRuns.request`](../../src/server/trpc/research-runs.ts) procedure
  does not accept a client-supplied `summaryOrigin`.
- Ask can dispatch a run from an authorized turn. The repository links its
  originating turn, and a note-bound conversation supplies its note when the
  request omits a destination. The [run view](../../src/components/research/ResearchRunPanel.tsx)
  shows progress, gaps, and source citations. Run status and report quality
  are separate: a completed investigation can find insufficient evidence.

[`createResearchRunsRepository.request`](../../src/db/research/runs.ts) owns
admission, deduplication, and receipts. The accepted run pins its policy,
questions, and applicable source and identity revisions. A start hint can
accelerate a committed request; the scheduled reconciler recovers accepted
work. A stop request commits cancellation before runtime cleanup is attempted.

## Native investigation and publication

```mermaid
flowchart LR
    Run["Postgres: accepted run and pinned policy"] --> Dispatch["dispatchResearchRun"]
    Dispatch -->|"async start or inspect"| Workflow["ResearchInvestigationWorkflow"]
    Workflow --> Agent["ResearchWorkflowAgent prepares authorized scope"]
    Agent --> Model["Model investigates the admitted questions"]
    Model -->|"select next read"| Tools["Bounded search, retrieval, and evidence reads"]
    Tools --> Evidence["Saved source snapshots and operation receipts"]
    Evidence -->|"return inspected evidence"| Model
    Model --> Candidate["Candidate with issued citation references"]
    Candidate --> Validate["Application validates questions and exact evidence"]
    Validate -->|One bounded correction| Model
    Validate -->|Accepted| Commit["Commit findings, report, receipt, and research.completed"]
```

[`ResearchInvestigationWorkflow`](../../src/ai/research/agent/workflow.ts)
coordinates the current `research-workflow-v3` lane. The
[`ResearchWorkflowAgent`](../../src/ai/research/agent/investigation.ts) carries working
context; [`createOperations`](../../src/server/research/operations.ts) and the
[evidence adapter](../../src/server/research/evidence.ts) reload persisted
authority before effects. Search results are candidates until retrieved.
The current lane uses Firecrawl for new page retrieval. Tool and inference
receipts keep uncertain paid calls from being resubmitted as fresh work.
Manual V3 availability can pass even without a Firecrawl credential. The
retrieval tool then reports new page retrieval as unavailable; a configured
investigator alone does not establish source availability.

`publishResearchCandidate` is a Workflow-controlled application call, not a
model tool. [`resolveResearchReferences`](../../src/ai/research/agent/citation-references.ts)
maps issued references to exact occurrences in saved evidence, including cases
where the same quote appears more than once. The application validates admitted
question coverage and checks the canonical evidence. One bounded correction can
reuse issued evidence; a citation that resolves still does not by itself prove
the claim. [`publishResearchAgentReport`](../../src/db/research/agent-publication.ts)
commits report, findings, event, and receipt together. An exact publication
replay can acknowledge that commit even if the live source later changes.

[`readResearchRunPolicy`](../../src/config/research-runs.ts) selects policy for
new work; [`dispatchResearchRun`](../../src/ai/research/runs/dispatch.ts) routes
using the saved execution version:

| Lane                      | Role                                                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `research-workflow-v3`    | Current investigator. New agent-backed pins use `fact-check-v2`; automatic Summary and keyed profile fact requests require this lane.                                                |
| `workflow-v1`             | Earlier run planner/synthesis Workflow; still selectable for generic requests when agent execution is off.                                                                           |
| `research-agent-v2`       | Historical run pin, still routed to its own agent for execution and recovery. New policy selection does not produce this pin.                                                        |
| Legacy contact batch/item | Separate repository, per-item generation and [`ResearchWorkflow`](../../src/ai/research/workflow.ts). Historical reads, cancellation/retry, and legacy callers retain that contract. |

## Profile display, provenance, and recall

```mermaid
flowchart LR
    Report["Published report and exact citations"] --> History["Contact history projection"]
    History --> Profile["Sourced findings on the profile"]
    Report --> Event["research.completed with canonical run ID"]
    Event -->|"async delivery"| Memory["research-memory-v1 subscriber"]
    Ledger["Saved claim-to-subject mapping"] --> Memory
    Memory --> Validate["Recheck publication, subjects, and provenance"]
    Validate --> Knowledge["Existing actor-scoped knowledge and receipts"]
    Knowledge --> Ask["Ask memory recall"]
    Knowledge --> Recall["Person-scoped Research recall"]
```

[`createContactResearchHistoryRepository`](../../src/db/research/contact-history.ts)
projects canonical runs and legacy batches without copying findings. For
Summary-origin research, the projection shows only claim keys linked to the
displayed person; whole-report prose stays on the run. In Ask, the contact read
can expose bounded [`researchFacts`](../../src/ai/assistant/context/research-facts.ts)
separately from authored fields. A Research publication does not rewrite the
profile. [`createAssistantProfileRepository`](../../src/db/assistant/profiles.ts)
owns a distinct sourced write path with turn authority, field ownership, and
expected person/contact revisions.

[`rememberPublishedRun`](../../src/db/assistant/research-memory.ts) consumes the
canonical run as the original actor. Only cited, supported direct-evidence
findings on person-scoped runs qualify. It rechecks live source and profile
fences for new writes, then resolves subjects through the admitted claim mapping
and validates the saved report, finding, and source snapshots through
[`research-sources.ts`](../../src/db/assistant/research-sources.ts). Person-free
runs stay on the note/report journey; legacy batch completions do not qualify for
this subscriber. Deterministic receipts preserve repeat delivery, per-fact
expiry, and later invalidation. Older saved evidence has its own read-time
provenance checks; a source revision does not imply automatic invalidation of
all dependent memory.

Ask recalls through [`createKnowledgeOperations.recall`](../../src/db/assistant/knowledge.ts):
a bounded literal search over the actor's active, unexpired memories, with
provenance checked before return. Research's `memory_recall` derives owner and
person from its live run rather than from model arguments. Recalled memory can
guide an investigation; current findings still need source evidence.

Useful regression entry points: [native Workflow repair and replay](../../tests/worker/research-workflow-runtime.test.ts),
[profile projection](../../tests/db/research-contact-projection.test.ts), and
[memory provenance and lifecycle](../../tests/db/research-memory.test.ts).
