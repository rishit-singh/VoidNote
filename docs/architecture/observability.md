# Observability

Use a trace to see where time went and how an operation reached its outcome.
Use the saved command, domain record and usage receipt to establish what
actually committed. These sources answer different questions, especially when
the browser disconnects or a provider response is lost.

```mermaid
flowchart LR
  A["Worker fetch and authenticated procedure"] --> B["Durable acceptance with W3C carrier"]
  B --> C["Later Think or Workflow invocation restores the carrier"]
  C --> D["Model, tools and publication spans"]
  D --> E["Application event with carrier"]
  E --> F["Queue subscriber restores the carrier"]
```

## Trace across the asynchronous boundaries

[`worker.ts`](../../worker.ts) and the
[Worker instrumentation](../../src/telemetry/worker.ts) create server-side
request and operation spans. Browser-supplied fetch trace context isn't
accepted. At durable admission, [`context.ts`](../../src/telemetry/context.ts)
captures a valid W3C `traceparent` and optional `tracestate`. The carrier is
stored separately from command identity in Assistant turns, note Summary jobs,
research runs, conversation summary jobs and application events. Native Ask
preserves it in its local admission before SQL projection.
[Migration 0027](../../drizzle/0027_connected_trace_context.sql) adds these
nullable columns. Older rows and invalid or missing carriers fall back to
the active context rather than blocking the operation.

The HTTP span ends at the response. Model, tool, publication, retry and event
delivery spans record their own invocation durations. The
[AI SDK integration](../../src/telemetry/agent.ts) creates GenAI spans using
the accepted context; the [event consumer](../../src/events/runtime.ts) restores
the event context after claiming a delivery. This connects current
execution paths, including Research V3, without implying that every legacy
executor, scheduled retry or later accounting export has one shared trace.
The [explicit execution exporter](../../src/telemetry/execution.ts) traces
application stages; [Summary telemetry](../../src/telemetry/summary.ts) can
correlate detached stages by a deterministic job trace ID when no valid
active span is available.

The [live exporter](../../src/telemetry/live.ts) sends bounded completed-span
batches and Logfire pending placeholders for eligible Worker fetch and GenAI
spans, without waiting for the root to finish. Export requires
`LOGFIRE_TOKEN` and an HTTPS `LOGFIRE_BASE_URL`. Use `service.name=voidnote`
and the configured environment, then filter by trace ID or the relevant
request, job, run or turn ID where present. The
[database connection wrapper](../../src/db/connection.ts) records query count,
first dispatch, work and close timing. First dispatch includes caller
preparation and connection setup; it isn't a direct measurement of pool wait.

## Diagnostics, privacy and limits

[`reportDiagnostic`](../../src/telemetry/diagnostics.ts) writes structured
records to the browser console or Worker logs. It carries a stable operation
and outcome (`failed`, `retry`, `deferred`, `skipped`), safe scope IDs and
bounded error categories and codes, without raw exception messages, stacks
or provider payloads. Browser diagnostics don't by themselves reach Logfire.
The [swallowed-error audit](../../scripts/audit-swallowed-errors.ts) finds
syntactic candidates for review; some catches intentionally validate, fall
back or defer to another owner.

`LOGFIRE_CAPTURE_CONTENT=true` enables bounded request and model/tool content;
the committed development and staging configurations enable it, while
production does not. [Capture filtering](../../src/telemetry/capture.ts)
redacts recognized credential and ticket fields, binary data, and URL
userinfo, queries and fragments. Captured prose can still contain user or
provider content. Redaction is selective, so treat content-enabled traces as
private data. [Export limits](../../src/config/telemetry.ts) bound fields,
spans, queues, batches and timeouts. Sampling, dropped spans and collector
failures can leave an incomplete trace, and exporting does not retry domain
work or make a failed operation successful.

[`check-execution-telemetry.ts`](../../scripts/check-execution-telemetry.ts)
can probe the configured collector with synthetic spans. It doesn't exercise
authentication, persisted admission or a model. For real acceptance, link the
actual procedure, job, provider and publication trace to the saved output and
[usage receipt](inference-and-usage.md). See the
[connected-tracing](../2026-11-29-connected-agent-tracing.md) and
[failure-observability](../2026-11-28-failure-observability.md) implementation notes.
