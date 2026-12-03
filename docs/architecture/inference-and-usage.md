# Inference and usage

New work uses usage-only accounting. A feature still needs an authorized scope,
an enabled provider and a valid model or provider configuration. Execution
keeps its pinned model, contract and per-operation bounds; request estimates
and runtime limits constrain execution without reserving prepaid dollars.

```mermaid
flowchart TD
  A["Authorize scope and validate pinned execution policy"] --> B{"Execution owner"}
  B -->|Native Assistant| C["Fence the step and claim in the thread Durable Object"]
  B -->|SQL-backed inference or services| D["Claim the stable request or operation in Postgres"]
  C --> E["Dispatch the provider request for the claimed identity"]
  D --> E
  E --> F["Validate and publish the domain result"]
  E --> G["Observe authoritative token totals or service units"]
  C --> H["Export the native claim and any known totals to Postgres"]
  G -->|Assistant| H
  G -->|SQL-backed| I["Settle the corresponding Postgres usage receipt"]
```

Publication and accounting have separate outcomes. A failed or cancelled job
can incur usage; a completed job can lack a provider usage report. The native
Assistant export can persist a claim before totals arrive. A claim with unknown
usage is evidence of admission, never permission to send the request again.

## Who owns the claim?

| Feature                      | Execution and accounting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ask (Assistant)              | The [thread runtime](../../src/ai/assistant/runtime.ts) fences each native model step before I/O. The [Cloudflare composition root](../../src/ai/assistant-runtime.ts) persists local claims and raw provider totals, and exports them asynchronously through `exportInference`. A rotating [bounded queue](../../src/ai/assistant/usage.ts) retains failed exports for retry without starving later entries. Historical SQL-admitted steps claim via [Assistant services](../../src/ai/assistant-services.ts); their observed totals also use the local export path, with `recordInference` for the SQL claim. Tool side effects have their own receipt identities. |
| Note Summary                 | The [Summary service](../../src/ai/summary/service.ts) claims by Summary job ID, after the source and model request are prepared. The [Summary agent](../../src/ai/summary/agent.ts) observes raw usage; publication still validates the pinned snapshot, current revisions and output contract.                                                                                                                                                                                                                                                                                                                                                                     |
| Conversation Summary         | The [Workflow runtime](../../src/ai/conversation-summaries/runtime.ts) uses its own job ID and a [single tool-free Workers AI request](../../src/ai/conversation-summaries/model.ts). The checkpointed generation can retain observed usage even when the candidate text fails validation. This is a derived Ask-history summary, independent of note Summary.                                                                                                                                                                                                                                                                                                       |
| Research                     | The [current research agent](../../src/ai/research/agent/runtime.ts) coordinates [run-scoped model and tool operations](../../src/db/research/agent-operations.ts) and [settlement](../../src/ai/research/agent-settlement.ts). A submitted or uncertain operation is never reclaimed for another provider call. Historical [run](../../src/ai/research/runs/runtime.ts) and [batch](../../src/ai/research/runtime.ts) runtimes keep their original identities and checkpoint paths. Firecrawl bills in provider units when an authoritative response supplies them.                                                                                                 |
| Slack connection and sharing | [Connector operations](../../src/server/connectors.ts) claim Composio service usage before external I/O and persist their linkage or share outcome separately. The current connector responses report usage as `unreported`; a successful share or provider request ID does not supply a charge count.                                                                                                                                                                                                                                                                                                                                                               |

## What counts as usage

The [usage repository](../../src/db/usage/repository.ts) keys model receipts
by `(workspace_id, request_id)` and service receipts by
`(workspace_id, provider, operation_id)`. `inference_usage` retains the model,
input bound and maximum output alongside optional **observed** input and output
tokens. `service_usage` retains an optional estimate alongside optional
**observed** units. Estimates and observations are different values; actual
usage can exceed an estimate. Repeating the same settlement is idempotent;
conflicting totals are rejected.

The Workers AI binding is observed before an adapter can substitute zeros for
missing counters. The [stream wrapper](../../src/ai/inference/stream-usage.ts)
requests raw usage, and the [bounded parser](../../src/ai/summary/usage.ts)
settles only a complete, unambiguous report. Interim choice frames, a truncated
stream and missing counters do not establish totals. Firecrawl credits are
recorded when the provider returns authoritative evidence; ordinary scrape
responses can have a request ID without charge units. Model telemetry, response
text and provider diagnostics are useful for investigation, but receipts are
the accounting authority.

The previous allowance tables—`inference_rates`, `inference_budgets`,
`inference_receipts`, `summary_inference_budgets`,
`summary_inference_reservations`, `service_budgets`, and
`service_budget_operations`—remain readable for historical work and supported
late settlement. New claims check legacy identities so a historical submission
cannot regain dispatch eligibility. Where legacy service constraints reject a
charge above the old estimate, the usage repository records the observed value
as a superseding receipt, preserving the historical row without counting the
operation twice. See [the usage-only cutover](../2026-11-28-usage-only-execution.md)
and the [database model guide](database-models.md).
