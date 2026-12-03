# State ownership

The component that executes work may not own the result users read. Assistant
illustrates the split most clearly: its Durable Object can already know a command
was accepted while PostgreSQL is still missing the turn.

```mermaid
flowchart LR
    subgraph Object["Assistant Durable Object namespace"]
        CMD["Command object: immutable workspace command fingerprint"]
        THREAD["Thread object: active turn, pinned policy, pending export and rejection archive"]
        THINK["Think: native submission, session and provisional output"]
        USAGE["Thread storage: unexported usage and bounded history cache"]
        THREAD --> THINK
        THREAD --> USAGE
        THREAD -->|"claim exact identity"| CMD
    end
    subgraph SQL["PostgreSQL"]
        AUTH["Membership, thread access and canonical predecessor"]
        CHAT["Canonical turns and messages"]
        DOM["Domain entities, command receipts and provenance"]
        SETTLED["Usage ledger"]
    end
    THREAD -->|"synchronous authorization and bootstrap"| AUTH
    THREAD -->|"async admission and terminal publication"| CHAT
    THINK -->|"authorized application tools after turn projection"| DOM
    USAGE -->|"async export of claims and known totals"| SETTLED
```

| Owner                      | What is durable or authoritative there                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Assistant thread DO**    | Local admission receipt, active execution and policy, requested model steps, tool progress, pending publication, cancellation intent, rejected admission archive, history cache, provisional output, and unexported usage. Think separately persists its native submissions and session. The same namespace has command-scoped objects that store the immutable identity claim; these never execute turns. |
| **Recording Summary**      | SQL owns the job, pin and published Summary; private R2 owns the immutable input snapshot. The Workflow checkpoints orchestration; the Summary Think DO holds native work and per-job working state. The SQL publication transaction is the authority for success.                                                                                                                                         |
| **Research**               | SQL owns requests, pinned runs, questions, operation receipts, findings, and published results. The native Investigation Workflow checkpoints orchestration; the Research Think DO holds scoped working state, evidence references, and pending usage. Older lanes have distinct execution owners; see [Research](research-workflow.md).                                                                   |
| **Conversation Summaries** | SQL owns the pinned message range, job and saved summary. Its Workflow owns the inference and recovery checkpoints. A conversation summary read does not add a chat message.                                                                                                                                                                                                                               |
| **PostgreSQL**             | Canonical identity, memberships, notes, contacts, recording metadata, transcript and corrections, saved chat, published analysis and research, memory and artifact metadata, receipts, delivery state, and usage. See the [database guide](database-models.md).                                                                                                                                            |
| **R2**                     | Private recording and processing bytes, immutable Summary context snapshots, and published artifact objects. SQL stores recording and artifact metadata and keys; an artifact publication can temporarily retain content in SQL for asynchronous export.                                                                                                                                                   |
| **Browser**                | TanStack Query owns the scoped server-state projection; Zustand and local storage own interaction and recovery state. IndexedDB holds recoverable recording chunks and manifests. Provisional stream frames are a view of execution, not canonical history.                                                                                                                                                |

In-flight promises, mutex-like promise chains, adapter instances, and local
generation counters are disposable. The runtime uses them to coordinate work
while an isolate is alive; recovery uses durable identities, records, and
schedules. An unavailable read does not prove a record is missing.

**Source:** [Assistant runtime](../../src/ai/assistant/runtime.ts),
[Assistant composition and usage](../../src/ai/assistant-runtime.ts),
[analysis repository](../../src/db/analysis/repository.ts),
[snapshot storage](../../src/ai/context/storage.ts),
[Research operations](../../src/server/research/operations.ts), and
[query runtime](../../src/lib/query-runtime.ts).
