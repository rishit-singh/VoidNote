# Events and reconciliation

Domain transactions commit application facts. Queue messages move delivery IDs,
and browser sockets wake a scoped reader. Neither transport is the authoritative
record of an event or a job.

```mermaid
flowchart LR
    Mutation["Domain transaction"] --> Outbox["Postgres event and independent subscriber deliveries"]
    Outbox --> Reserve["Reserve dispatch in Postgres"]
    Reserve --> Queue["Cloudflare Queue: deliveryId"]
    Reserve -->|No Queue binding| Claim["Claim delivery lease and load event"]
    Queue --> Claim
    Claim --> Subscriber["Run one subscriber"]
    Subscriber -->|Success| Complete["Complete matching lease"]
    Subscriber -->|Recoverable failure| Retry["Persist backoff or terminal exhaustion"]
    Retry -->|When eligible| Reserve
    Subscriber -->|Activity| Feed["Commit recipient feed row"]
    Feed --> Hub["ActivityHub wake-up"]
    Hub --> Browser["Browser reads authorized changes after cursor"]
```

## Transactional outbox and queue leases

[`appendApplicationEvent`](../../src/db/activity/repository.ts) writes the
[validated event](../../src/contracts/activity.ts) and its deliveries in the
same transaction as the domain effect. Exact event replay deduplicates;
reusing an event identity for a different outcome is a conflict. Each
subscriber has a separate row, so a delivery failure cannot suppress a
healthy sibling such as the activity notification.

[`dispatchApplicationEvents`](../../src/events/runtime.ts) calls
`reserveDispatch` before sending `{ deliveryId }`. The reservation expires if
the send or acknowledgement is lost. Without a Queue binding, dispatch goes
through the same consumer inline. `consumeEventDelivery` claims a lease,
reloads the event from Postgres, and runs the named subscriber. `complete` and
`retry` match the current lease ID so a late worker cannot acknowledge a newer
attempt. Backoff and terminal exhaustion are database state; duplicate Queue
messages cannot bypass them. [`worker.ts`](../../worker.ts) retries the Queue
message if the consumer throws. When the consumer handles a failure by saving
retry state, the worker can acknowledge the message and leave recovery to the
outbox. After a successful automatic Summary delivery, it acknowledges before
scheduling the optional runtime hint.

| Subscriber              | Trigger and durable effect                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `activity-v1`           | Every application event: write the actor's scoped feed row when still authorized.                                  |
| `automatic-summary-v1`  | `transcript.ready` or `transcript.corrected`: when configured, admit a Summary of the exact transcript generation. |
| `automatic-research-v1` | `summary.published`: record the manifest's assignments and admit eligible runs from that exact publication.        |
| `research-memory-v1`    | `research.completed` with a canonical run ID: remember eligible published person findings.                         |

See [Summary admission](summary-workflow.md) and
[Research publication and memory](research-workflow.md) for the authority
checks performed inside those handlers.

## Activity feeds and workflow recovery

Activity has a durable change feed and an inbox projection. Quiet changes such
as `profile.changed` can invalidate queries without creating a visible inbox
item. [`createActivitySubscription`](../../src/server/activity.ts) checks
workspace access and issues a short-lived, single-use ticket for a
workspace/user [`ActivityHub`](../../src/events/activity-hub.ts). The hub
broadcasts only a wake-up, and subscription leases expire. On wake-up or
reconnect, [`ActivityCenter`](../../src/components/activity/ActivityCenter.tsx)
catches up by cursor through the authenticated
[activity router](../../src/server/trpc/activity.ts), preserving read state
and invalidating the affected TanStack Query records. A lost socket wake-up
cannot erase a saved feed row.

Event delivery and job recovery solve different failures. The scheduled handler
in [`worker.ts`](../../worker.ts) runs the event dispatcher alongside
domain-specific reconcile loops. Recording uses a persisted submission marker
and can observe an existing provider job; Summary reconciles its stable
Workflow and cancellation cleanup; Research routes by execution pin and
settles known operation receipts; conversation summaries can recover a terminal
checkpoint without restarting paid generation. A completed event delivery
does not by itself prove a downstream Workflow ran or published.

Useful regression entry points: [atomic events, leases, and retries](../../tests/db/activity.test.ts),
[socket tickets and wake-ups](../../tests/worker/activity-hub.test.ts), and
[browser catch-up and read state](../../tests/e2e/activity.spec.ts).
