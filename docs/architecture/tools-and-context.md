# Assistant tools and context

Assistant prepares a bounded conversation context, then lets the model request
relevant application evidence. An available capability, an authorized resource,
a retrieved row, and evidence supplied to the model are separate things. A
scope envelope identifies eligible tools and the current note ID; it is not
evidence that the note or an external provider is available.

```mermaid
flowchart LR
    P["Pinned policy and authorized conversation scope"]
    H["Canonical history or DO history cache with matching SQL predecessor"]
    S["Optional valid conversation summary and covered message IDs"]
    C["Bounded continuity and current user text"]
    R["Selective tool reads: note, transcript, people, memory, research"]
    V["Scoped, bounded result with source IDs, revisions, coverage and cursors"]
    M["Model input: continuity plus evidence actually retrieved"]
    P --> H --> C
    P --> S --> C
    P --> R --> V --> M
    C --> M
```

`beforeTurn` reads or reuses authorized history and validates any saved
conversation summary. The [history cache](../../src/ai/assistant/context/history-cache.ts)
matches workspace, actor, thread, configured history limit, and the canonical
predecessor from admission, including the actual cached tail. A miss falls back
to authorized SQL. A successful empty predecessor avoids the history read.
An asynchronous post-publication refresh is fenced by generation and cannot
delay retirement of an acknowledged answer. Previous messages and derived
summaries carry intent and continuity; they do not automatically become
evidence for a new answer. Covered message IDs, not timestamps alone, determine
what is summarized, and current grounded contracts retain earlier user text.

[`createAssistantReaders`](../../src/ai/assistant/context/retrieval.ts)
produces scoped retrieval results, including bounds and coverage for paginated
transcript reads. `transcript_read` supports an optional time and speaker
scope; a terminal page means the selected range is exhausted from that
cursor, not that the whole transcript was inspected. Research lookups preserve
freshness, run identity and evidence details; literal memory recall preserves
the distinction between a scoped zero-match query and a blanket absence claim.

## From model call to domain effect

```mermaid
sequenceDiagram
    participant M as Model / Think
    participant A as Assistant runtime
    participant S as Application service
    participant D as Repository / SQL
    M->>A: Tool call with input and toolCallId
    A->>A: Check turn, pinned tools, step and budgets
    A->>D: Ensure canonical admission exists
    A->>A: Parse pinned schema, derive operation ID, resolve scoped source refs
    A->>S: Execute with live turn scope
    S->>D: Recheck authorization and revisions, then read or commit effect
    D-->>S: Evidence or operation receipt
    S-->>A: Bounded result and provenance
    A-->>M: Model-facing projection
    Note over A,D: Unknown write outcomes block further mutations, while reads may reconcile
```

The [tool contract entry point](../../src/ai/assistant/tools/index.ts) resolves
the saved version. [V8](../../src/ai/assistant/tools/current.ts) accepts scoped
handles for evidence-bearing writes; [historical contracts](../../src/ai/assistant/tools/historical.ts)
retain the input and description each admitted version expects.
`getTools` assembles Think's model-facing tools from that pin.
`beforeToolCall` enforces execution-level limits and required grounding.
The [service implementation](../../src/ai/assistant/services/implementation.ts)
rechecks canonical turn identity and authorization before dispatching to
application operations. The shared [service ports](../../src/ai/assistant/services/ports.ts)
describe the internal outcome (`summary`, `data`, `sources` and any explicit
invalidations); model-facing projections are further bounded and versioned.
The repository owns authorization inside the transaction, revisions, and
operation fingerprints. [Operation IDs](../../src/ai/assistant/tools/operation-id.ts)
derive from the workspace, thread, turn, tool invocation and name.

| Capability             | Tools and effect                                                                                                                                                         | Owning implementation and receipt                                                                                                                                                                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Context and transcript | `context_read`, `transcript_read`: scoped reads                                                                                                                          | [Readers](../../src/ai/assistant/context/retrieval.ts), [transcript evidence](../../src/db/assistant/transcript-evidence.ts). Coverage and pagination travel with the read. V5 requires initial grounding; current versions retrieve selectively.                                                                            |
| Notes and history      | `notes_search`, `notes_get`, `history_search`: reads                                                                                                                     | [Service cases](../../src/ai/assistant/services/implementation.ts), [history retrieval](../../src/db/assistant/retrieval.ts). Historical messages serve continuity; selected current evidence may supply provenance.                                                                                                         |
| Contacts               | `contacts_search`, `contacts_get`: reads; `contacts_create`, `contacts_update`: transactional writes in supporting pins                                                  | [Readers](../../src/ai/assistant/context/retrieval.ts), [profile repository](../../src/db/assistant/profiles.ts). Writes check field ownership, revisions and independent source evidence; the acknowledged SQL write and receipt share the transaction.                                                                     |
| Memory                 | `memory_recall`: read; `memory_remember`, `memory_revise`, `memory_invalidate`: transactional writes                                                                     | [Knowledge repository](../../src/db/assistant/knowledge.ts). Reads and writes retain scope; writes pin operation identity and preserve revision history.                                                                                                                                                                     |
| Research               | `research_lookup`, `research_get`, `research_status`, `work_list`: reads where exposed; `research_dispatch`, `research_cancel`: request or control separate durable work | [Service cases](../../src/ai/assistant/services/implementation.ts), [run repository](../../src/db/research/runs.ts) and [dispatch](../../src/ai/research/runs/dispatch.ts). A modern accepted run is not an answer. Legacy batch dispatch can cross multiple effect boundaries; an ambiguous result is not safe to resubmit. |
| Artifacts              | `artifact_get`: bounded read; `artifact_create`: transactional SQL mutation                                                                                              | [Knowledge repository](../../src/db/assistant/knowledge.ts) owns the save and receipt. Optional [R2 publication](../../src/ai/assistant-artifacts.ts) is asynchronous and separate.                                                                                                                                          |
| Skills and connectors  | Native skill activation and resource reads; no generic connector tool in the current Assistant pin                                                                       | [Pinned skills](../../src/ai/assistant/skills/index.ts). Research's connector/discovery capabilities have their own gates and effect receipts. A skill supplies instructions, never authorization.                                                                                                                           |

V8 source handles are issued by this turn's authorized reads.
[Reference resolution](../../src/ai/assistant/context/references.ts) resolves
them to exact source payloads before a write, including revisions and publication
identity. Mutation receipts and final chat publication check those dependencies
again at their own boundaries. A definite rejection can be corrected using
fresh authorized evidence; an uncertain write cannot be repeated or replaced
by another mutation in the turn.
