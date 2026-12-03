# Admission and write-back

Native admission separates the time needed to accept a command from the time
needed to persist the canonical chat history. It is selected by
`ASSISTANT_NATIVE_ACCEPTANCE` in [environment configuration](../../wrangler.jsonc).
The checked-in staging configuration enables it. The SQL-first entry point
remains for environments with the switch off and the runtime can still recover
work originally admitted in SQL.

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Authenticated tRPC
    participant D as Assistant thread DO
    participant C as Workspace command identity DO
    participant S as Postgres
    participant T as Think in thread DO
    B->>A: assistant.send with stable turn ID
    A->>D: admitAssistantTurn(actor, command, policy)
    D->>S: prepareAdmission: authorize and read predecessor
    S-->>D: Scope, stable message ID and proposed sequence
    D->>C: Claim ID for exact actor, scope and text
    C-->>D: Claimed or exact replay
    D->>D: Persist local receipt and arm reconciliation
    D->>T: submitMessages with deterministic submission ID
    T-->>D: Native submission accepted or already present
    par Modern client acknowledgement
        D-->>A: Durable receipt
        A-->>B: Accepted turn and user message
    and Asynchronous SQL projection
        D->>S: exportAdmission exact receipt
        S->>S: Authorize, lock and commit turn, message and thread update
        S-->>D: Acknowledge canonical projection
        D->>D: Mark admission exported
    end
    Note over D,T: First model step may precede write-back, with live thread authorization
    Note over D,S: Tools and final publication require the canonical projection
```

In [`queries/assistant.ts`](../../src/queries/assistant.ts), `requestAssistantTurn`
checks the exact persisted pending command before `sendOnce` reuses or opens a
verified thread. [`assistant.send`](../../src/server/trpc/assistant.ts) calls
[`acceptAssistantTurn`](../../src/server/assistant.ts), which adds the principal,
policy and trace context to the internal RPC. An older client that omits
`acceptance: "durable-v1"` uses the same native writer when the switch is on, but
waits for projection so turn-only Stop can find the thread in SQL.

`acceptTurn` serializes admission per thread. The command-scoped object's
immutable fingerprint fences reuse of a workspace turn ID across threads.
`#submitAcceptedTurn` inspects the same Think submission before enqueueing.
`reconcileAssistantAdmission` calls `#projectAdmission`, which exports the
original receipt through the service to
[`createAdmissionOperations`](../../src/db/assistant/admission.ts). Its SQL
transaction locks the scope, checks the exact predecessor and acceptance
sequence, inserts the turn and deterministic user message together, and updates
the thread. It validates exact replays and does not restart a terminal turn.
The DO records `exported` only after acknowledgement.

## Lost acknowledgement and Stop

The browser's [pending command store](../../src/stores/pending-assistant.ts)
retains exact intent until acknowledgement or a definite rejection. Recovery
uses the same workspace, thread, turn and text; the UI can compare discovered
history and receipts before stitching the command into its scoped cache. Lost
acknowledgement can mean the DO or SQL accepted the command. Reusing an ID with
different inputs is a conflict. If native submission is missing after local
acceptance, reconciliation can submit the same native identity before a model
step has been claimed; it does not rerun an uncertain paid step.

`cancelAssistantTurn` and `cancelOnce` send Stop through `assistant.cancel`.
`cancelAcceptedTurn` authorizes scope, records local intent, calls Think's
cancellation, and drives terminal persistence. Before projection, it can
return the local cancelled receipt. If publication is in flight, the SQL lock
can determine that completion already won; Stop returns that terminal winner.
Old turn-only calls resolve the thread via SQL. Cancellation fences later
effects; a submitted provider operation may already have consumed usage.

## Reading during write-back

[`readAssistantAdmissionHistory`](../../src/ai/assistant/admission-history.ts)
reads the DO **before** querying SQL on the newest page when native admission is
enabled. Cursor pages remain SQL-only. If SQL were read first, a projection
could commit and the DO could retire its local receipt between reads, leaving
neither snapshot showing the message.

```mermaid
sequenceDiagram
    participant H as History procedure
    participant D as Assistant DO
    participant S as Canonical SQL
    H->>D: Read authorized admission snapshot first
    D-->>H: Pending receipt or archive revision
    D-->>S: Projection may commit after the DO read
    H->>S: Read SQL page and check exact rejected turn when relevant
    S-->>H: Canonical history and newest acceptance
    H->>H: Deduplicate by message ID and prefer newer or terminal SQL
```

A permanent export rejection is archived in the DO and is not appended to the
canonical sequence. It can coexist with a canonical message: SQL may have
committed before its acknowledgement was lost and later export failed after
access changed. The SQL reader checks for the exact turn across page boundaries
before reporting absence. A failed DO read is a history read failure, not
authority to clear pending or cached work. The browser merges acceptance
receipts using predecessor and sequence checks, refreshes rejected archives by
revision, and keeps later canonical results over stale local snapshots.
