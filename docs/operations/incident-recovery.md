# Incident recovery

Start with the affected environment, deployed commit and Cloudflare version,
operation time, and its stable request, command, job, or run ID. Read the
durable status before retrying. A client timeout or a failed read can follow a
committed command. A successful Workflow step can also return a rejected
publication: inspect its result and the saved row.

| Symptom                                                | Check and recovery boundary                                                                                                                                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command acknowledgement was lost                       | Reconcile the exact original ID and payload through the owning API. For native Ask, check the authorized admission/history readers and rejection archive; a missing SQL projection alone does not mean it was never accepted.                     |
| Model, Firecrawl, or connector submission is uncertain | Inspect the operation and usage receipts and reconcile with authoritative provider evidence when available. Preserve the original identity and unknown units; do not submit replacement work to settle accounting.                                |
| Saved recording or citation cannot play                | Check the authorized media/evidence route, then the exact object key and integrity metadata in private R2. A restored object must match the saved reference. Treat the local capture manifest and the Postgres row as separate recovery evidence. |
| A terminal job has no notification                     | Check the publication transaction and application event, then the subscriber delivery and the recipient's Activity row. Retry the existing delivery path independently of inference.                                                              |
| Stop succeeded but work still appears to run           | Check the domain cancellation, pending cleanup or cancellation-dispatch marker, and runtime state independently. Reconcile termination through the owning scheduler; cancellation does not establish that provider usage is known.                |
| A new RPC fails immediately after release              | Compare HTTP and DO invocation versions. Retry the authorized read-only probe after convergence before changing code or resubmitting a paid command.                                                                                              |

Use [observability](../architecture/observability.md) to correlate these
boundaries and [admin operations](../admin.md) for the supported inspection
commands. If a delivery or configuration change is needed, use the checked
[release path](deployment.md) and account for schema compatibility and durable
jobs already admitted under earlier contracts. In particular, retain the
native Ask reconciliation owner while unprojected commands can still exist.

The [Workflow recovery notes](../2026-11-30-workflow-evidence-and-recovery.md)
document actual publication, transport and deployment-propagation failures;
the [native admission notes](../2026-12-01-summary-tolerance-and-chat-admission.md)
explain the Ask rollout and lost-acknowledgement cases.
