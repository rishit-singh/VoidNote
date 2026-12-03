# Engineering walkthrough

VoidNote starts with a recording or an imported audio file. The note keeps the
audio alongside a transcript the reader can play, correct, and revisit. A
recording Summary turns that transcript into cited analysis. Ask can work in a
note or a standalone conversation, and Research can check specific assertions
against public evidence. A corrected speaker assignment says who spoke; a cited
claim says what the source asserts; a published finding records what the
investigation could establish. Keeping those distinctions lets readers inspect
the evidence without treating generated text as an authored profile field.

## From the browser to the runtime

The [system overview](system-overview.md) maps the Next.js browser and OpenNext
Worker to Postgres, private R2, Durable Objects, and Cloudflare Workflows. The
[app layout](../../src/app/layout.tsx) mounts
[`QueryProvider`](../../src/components/query-provider.tsx). The
[workspace shell](../../src/components/workspace/WorkspaceShell.tsx) uses
[session state](../../src/stores/use-note-store.ts) hydrated from
[`/api/session`](../../src/app/api/session/route.ts), where `requirePrincipal`
verifies the Supabase session and the repository resolves the workspace.
A failed session read is distinct from a verified empty workspace.

[`createQueryRuntime`](../../src/lib/query-runtime.ts) creates the TanStack
Query client and the typed tRPC options proxy. The browser cache is scoped to
user, workspace, and session generation; recoverable intent remains in local
storage. [`AssistantPanel`](../../src/components/assistant/AssistantPanel.tsx)
uses that cache for history and calls the Assistant command functions for
Send and Stop. The [HTTP route](../../src/app/api/%5Bprocedure%5D/route.ts)
delegates to `handleTRPCRequest`, and
[`authenticatedProcedure`](../../src/server/trpc/init.ts) resolves the principal
and fences cross-origin mutations. Repositories then check access to the actual
workspace and record. Audio transport, signed provider callbacks, and leased
output sockets use their own HTTP entry points.

The [Assistant runtime](assistant-runtime.md) uses Think in a per-thread Durable
Object. [`AssistantAgent`](../../src/ai/assistant/runtime.ts) owns native
execution; [`src/ai/assistant-runtime.ts`](../../src/ai/assistant-runtime.ts)
composes the Cloudflare binding, services, and model accounting. As the
[agent architecture](agent-architecture.md) explains, this is a conversation
runtime, while recording Summary and Research work on a saved job or run.

The [state ownership guide](state-ownership.md) explains the split: TanStack
Query displays remote state, local storage recovers exact browser intent, and
the thread object owns provisional execution and native receipts. Postgres owns
canonical history and domain effects. The diagram follows a modern client with
native admission enabled; SQL-first admission remains supported.

```mermaid
sequenceDiagram
    participant B as Browser
    participant R as Authenticated tRPC
    participant D as Assistant thread DO
    participant P as Postgres
    participant C as Workspace command-identity DO
    participant T as Think and Workers AI
    B->>B: Save exact pending Send
    B->>R: assistant.send
    R->>D: admitAssistantTurn
    D->>P: Authorize thread and prepare admission
    D->>C: Claim exact command identity
    C-->>D: New claim or exact replay
    D->>D: Persist local receipt
    D->>T: Submit stable native turn
    par Durable acknowledgement
        D-->>R: Durable acceptance
        R-->>B: Accepted user message and turn
    and Async SQL write-back
        D->>P: Export exact admission
    and Native execution
        T-->>D: Provisional output
        D-->>B: Output over leased socket
    end
    Note over D,P: Tools and final publication require the SQL projection
    D->>P: Publish validated response
    B->>R: Read saved history
    R-->>B: Canonical response
```

## Admission, tools, and write-back

1. **Send.** [`requestAssistantTurn`](../../src/queries/assistant.ts) matches
   the saved intent before `assistant.send` calls
   [`acceptAssistantTurn`](../../src/server/assistant.ts). The native object
   serializes admission per thread and fences reuse of the turn ID. A receipt
   can arrive before the user message is queryable in canonical history.
2. **Stop.** [`cancelAssistantTurn`](../../src/queries/assistant.ts) sends a
   scoped `assistant.cancel`; [`cancelAcceptedTurn`](../../src/ai/assistant/runtime.ts)
   handles a native turn even before projection. If completion already won
   the terminal race, Stop returns that result. Cancellation cannot take back
   a provider request that already ran.
3. **Lost acknowledgement.** [`pendingAssistant`](../../src/stores/pending-assistant.ts)
   retains the exact thread, turn, and text across reload. Recovery reconciles
   or resends that identity; a timeout is not a rejection, and a different
   payload cannot reuse the turn ID.
4. **Export admission.** [`reconcileAssistantAdmission`](../../src/ai/assistant/runtime.ts)
   sends the original receipt to [`exportAdmission`](../../src/db/assistant/admission.ts).
   The SQL transaction checks scope and the exact predecessor, then writes the
   turn and user message and advances the thread. A lost export response is
   replayed; a permanent rejection is archived outside canonical history.

The [admission and write-back guide](admission-and-writeback.md) covers the
receipt and archive contracts. After admission, the
[tools and context guide](tools-and-context.md) traces the model-facing
boundary: [`resolveAssistantExecutionContract`](../../src/ai/assistant/tools/index.ts)
selects the pinned [current](../../src/ai/assistant/tools/current.ts) or
[historical](../../src/ai/assistant/tools/historical.ts) tool contract.
[`createAssistantReaders`](../../src/ai/assistant/context/retrieval.ts) supplies
authorized context. Tool arguments express intent; references must resolve to
authorized evidence, and mutations commit in the owning domain transaction
with their own receipts.

5. **Publish a response.** [`onChatResponse`](../../src/ai/assistant/runtime.ts)
   stages the outcome. [`completeTurn`](../../src/db/assistant/turns.ts)
   validates sources and commits the message and terminal turn together.
   Streamed text is provisional; a tool write already committed in its own
   transaction can survive a failed reply. Publication retry uses the original
   payload rather than generating again.
6. **Read history.** [`readAssistantAdmissionHistory`](../../src/ai/assistant/admission-history.ts)
   reads native admission before SQL on the newest page and merges by stable
   identity. Older cursor pages are SQL-only. A failed read does not erase
   accepted or previously loaded work.

## From recording to evidence and knowledge

7. **Upload and process.** [`createRecordingRepository.acknowledge`](../../src/db/recording-repository.ts)
   commits upload readiness and processing admission together.
   [`RecordingProcessingWorkflow`](../../recording-workflow.ts) claims a
   submission before contacting pyannote. An ambiguous submit waits for
   reconciliation of the provider job instead of repeating the paid POST.
8. **Correct a speaker.** [`useTranscriptCorrections`](../../src/hooks/use-transcript-corrections.ts)
   submits through [`createTranscriptCorrectionRepository.command`](../../src/db/transcript-correction-repository.ts).
   A range split and assignment share one commit; Undo is another guarded
   command. Newer edits can block Undo, and the provider source stays intact.
   See [Recording and transcription](recording-and-transcription.md).
9. **Generate a Summary.** [`SummaryWorkflow`](../../src/ai/summary/workflow.ts)
   runs against the pinned transcript and policy.
   [`createAnalysisRepository.publish`](../../src/db/analysis/repository.ts)
   commits the Summary and `summary.published` together. A stale pin blocks
   a late publication; older saved versions retain their own citations.
10. **Dispatch Research from Summary.** [`admitSummaryResearch`](../../src/db/research/summary-admission.ts)
    saves exact assignments from the current publication and acknowledges
    each with its admitted run. Unresolved subjects remain visible without
    starting paid personal Research. See [Summary workflow](summary-workflow.md).
11. **Run an investigation.** [`ResearchInvestigationWorkflow`](../../src/ai/research/agent/workflow.ts)
    prepares the saved run, coordinates source tools, and can make one bounded
    correction of the report candidate. [`publishResearchAgentReport`](../../src/db/research/agent-publication.ts)
    commits validated findings, report, receipt, and event. An uncertain
    external operation is not a new submission.
12. **Publish research-derived profile information.** [`projectContactResearchRun`](../../src/db/research/contact-history.ts)
    puts the relevant keyed findings and citations on the person's profile
    without rewriting authored fields. [`updateProfile`](../../src/db/assistant/profiles.ts)
    is a distinct sourced command with turn authority, field ownership, and
    revision checks. See [Research workflow](research-workflow.md).
13. **Recall memory.** [`rememberPublishedRun`](../../src/db/assistant/research-memory.ts)
    writes eligible cited person findings to existing actor-scoped knowledge.
    [`createKnowledgeOperations.recall`](../../src/db/assistant/knowledge.ts)
    checks provenance and excludes expired or invalidated context; Research
    derives its recall subject from the run. Memory can guide a new answer or
    search without becoming a substitute for current evidence.

## Recovery, accounting, and what comes next

The [recovery guide](recovery-and-idempotency.md) follows the acknowledgement
boundaries across these journeys. A worker can recover an accepted intent, a
known provider receipt, or an unpublished saved result without assuming a
missing response means the external call never ran.

14. **Record inference usage.** [`AssistantAgent.reconcileInferenceUsage`](../../src/ai/assistant-runtime.ts)
    exports native claims and observed totals through
    [`exportInference`](../../src/db/usage/repository.ts). Publication and
    settlement have independent outcomes; a failed answer can incur usage,
    and an unreported count remains unknown. See [inference and usage](inference-and-usage.md)
    and [observability](observability.md) for the ledger and diagnostic paths.
15. **Dispatch and consume events.** [`appendApplicationEvent`](../../src/db/activity/repository.ts)
    commits subscriber deliveries with the domain mutation.
    [`dispatchApplicationEvents` and `consumeEventDelivery`](../../src/events/runtime.ts)
    relay an ID, claim its lease, and persist completion or backoff. A stale
    lease cannot acknowledge a later attempt; a lost socket wake-up is covered
    by cursor catch-up. See [events and reconciliation](events-and-reconciliation.md).

The [engineering trade-offs](engineering-tradeoffs.md) follow from those
boundaries: native acknowledgement reduces the wait for canonical write-back
but requires exact replay and a two-source newest-page read. Compact evidence
keeps model requests bounded but cannot make a partial read exhaustive.
Historical readers and executors add maintenance cost while old records,
accepted work, and unsettled receipts still depend on them.

The next work is to close the whole journey: verify cited findings on the
right profiles and sourced recall in a new chat, improve the handoff from
Summary admission status to canonical Research outcomes, and extend bounded
source coverage without losing evidence or recovery identity. A saved report,
a delivered event, or a passing isolated check proves only its own boundary.
