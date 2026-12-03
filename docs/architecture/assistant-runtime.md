# Assistant runtime

Assistant serves standalone Ask and note-scoped conversations. Both use a
thread-scoped Think agent. A note ID scopes tools; it does not preload the note
or authorize reads. Find the hooks in [`AssistantAgent`](../../src/ai/assistant/runtime.ts).
The [Worker composition](../../src/ai/assistant-runtime.ts) supplies real
services and observes provider usage. [The Worker](../../worker.ts) exposes an
application-controlled output route instead of exposing Think's generic router.

```mermaid
flowchart TD
    A["admitAssistantTurn / startTurn"]
    B["Think: submit or inspect native submission"]
    C["beforeTurn: verify identity; select bounded context"]
    D["beforeStep: apply pinned step and tool limits"]
    E["Model middleware: claim request; fence provider I/O"]
    F["beforeToolCall: enforce turn policy"]
    G["Tool executor: project admission; resolve evidence; call authorized service"]
    H["onChatResponse: prepare terminal result"]
    I["Durable pending export"]
    J["SQL acknowledgement, then release slot"]
    K["onSubmissionStatus / onChatRecovery: reconcile"]
    A --> B --> C --> D --> E
    E -->|"tool requested"| F --> G --> D
    E -->|"terminal"| H --> I -->|"async for native admission"| J
    K --> I
```

`getModel`, `getSystemPrompt`, `getSkills`, and `getTools` use the admitted
policy. Think retains the skill source as the object initializes. Its list and
resource calls resolve the active pinned bundle at turn time, so a warm object
can execute different historical versions without substituting newer schemas.
`beforeTurn` checks that Think is running a fresh application-admitted
submission. The request middleware fences each model step and checks live
authority before provider I/O. The runtime derives operation IDs and owns the
order of tool outcomes, cancellation, and durable state transitions.

## Streaming and the canonical answer

[`assistant.outputThreadLease`](../../src/server/trpc/assistant.ts) authorizes
the browser's thread subscription. `/api/assistant/output` upgrades accepted
same-origin requests, validates the lease and protocol, and relays bounded
output from the thread DO. The browser's
[`useAssistantOutput`](../../src/components/assistant/use-assistant-output.ts)
and [transport owner](../../src/queries/assistant-output.ts) track provisional
text, recover the stream where possible, and refresh saved history after
terminal state. The legacy per-turn output protocol has its own framing and
lease shape. Neither protocol accepts a user command.

```mermaid
sequenceDiagram
    participant T as Think
    participant D as Assistant thread DO
    participant P as Postgres publication
    T->>D: onChatResponse(requestId, result)
    D->>D: Verify turn and persist completion or terminal failure
    D-->>D: Schedule async reconcile for native execution
    D->>P: Ensure admission projected, then publish exact payload
    alt Retryable SQL failure or lost acknowledgement
        P--xD: Failure or no acknowledgement
        D-->>D: Keep pending export and active slot
        D->>P: Retry same pinned payload, without model or tool replay
    else Definitive source or access rejection
        P-->>D: Reject publication
        D->>D: Persist terminal failure instead
        D->>P: Write the terminal failure
    end
    P-->>D: Acknowledge terminal persistence
    D->>D: Clear turn references and release active slot
```

The runtime's `#queueCompletion` calls
[`prepareAssistantPublication`](../../src/ai/assistant/publication.ts) to build
the response and its provenance;
`#exportPending`, `retryExport`, and `#flushPending` keep the exact pending
payload. [`completeTurn`](../../src/db/assistant/turns.ts) locks execution
scope, checks SQL lifecycle and the output fingerprint, verifies memory and
profile supersessions, validates current sources, and commits the canonical
message and status together. Revalidation follows dependencies and revisions;
it is more than a check that source IDs exist. A terminal success acknowledges
only the same fingerprint. A source rejection does not cause a retry stripped
of evidence.

A tool transaction commits independently of terminal chat publication. A
memory edit, profile change, or artifact creation can succeed even when the
reply later fails. For artifact payloads selected for R2 publication,
the [artifact dispatcher](../../src/ai/assistant-artifacts.ts) has a separate
write and acknowledgement lifecycle.

See [admission and write-back](admission-and-writeback.md) for startup, history,
and Stop, [tools and context](tools-and-context.md) for authorization and
evidence, and [recovery](recovery-and-idempotency.md) for interrupted work.
