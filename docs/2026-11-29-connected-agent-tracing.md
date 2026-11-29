# Connected agent tracing

An authenticated Assistant send records the procedure, accepted input and outcome.
The acceptance transaction stores its originating W3C trace context separately
from command identity. Think restores that context when the queued turn runs.
Summary, Research V3, Conversation Summary and application-event delivery use the
same pattern with their existing jobs. Earlier rows with null context still run.

```text
Worker → tRPC acceptance → stored traceparent → execution
                                             → model / tool
                                             → publication / event delivery
```

The HTTP span ends at the response. Each later invocation has its own span and
duration. `src/telemetry/live.ts` exports completed spans in bounded batches and
uses Logfire pending placeholders for Worker fetches and GenAI operations.
`src/telemetry/agent.ts` attaches the official AI SDK integration at execution.
Usage receipts remain authoritative; span attributes do not authorize or replay
provider operations.

Apply `drizzle/0027_connected_trace_context.sql` before rolling out the Worker.
It adds five nullable columns without modifying historical rows. Export requires
`LOGFIRE_BASE_URL` and `LOGFIRE_TOKEN`. `LOGFIRE_CAPTURE_CONTENT=true` enables
bounded structured content; it is configured in development and staging, not
production. Credentials, lease tickets, binary data and URL query strings are
excluded. `src/config/telemetry.ts` defines export bounds.

The focused SDK test holds a controlled model response until the collector sees
its pending span, then verifies the completed model and agent retain the originating
trace ID. This proves the incremental export path against a local collector. An
authenticated turn on the deployed candidate with the actual Logfire Live tree,
saved answer and usage receipt is the remaining hosted acceptance check.
