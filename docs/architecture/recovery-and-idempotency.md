# Recovery and idempotency

Retries resume an identified operation. They do not infer from a timeout that
the first operation failed. Before deciding how to recover, identify which
component had authority to acknowledge the last effect.

| Boundary                            | Identity and recovery                                                                                                                                                                                                                                                            |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser → Assistant                 | The pending store retains the exact command. Retry the same turn ID and text; an active DO receipt, rejected archive, or canonical SQL row may already exist.                                                                                                                    |
| DO → Think                          | Inspect the deterministic submission first. A missing submission can be restored before any model request was claimed; an interrupted paid step is terminalized or reconciled, never repeated automatically.                                                                     |
| DO → PostgreSQL                     | Admission replay checks the immutable receipt, policy and predecessor; publication replay checks the output fingerprint. The DO keeps pending intent until the owning acknowledgement. A definitive source rejection becomes a persisted failure rather than another model turn. |
| Tool → repository / external system | A transaction validates scope, revision and operation identity. A successful receipt establishes the recorded effects of that command, not current source validity. Ambiguous external effects retain their original identities for reconciliation.                              |
| Job → Workflow                      | Dispatch and lookup use the saved job or run identity and pinned lane. Cancellation, publication, and workflow failure remain distinct outcomes, even if one request loses its acknowledgement.                                                                                  |
| Domain event → subscriber           | At-least-once transport uses SQL delivery rows, expiring leases, retries and conditional completion; another subscriber cannot consume a sibling's acknowledgement.                                                                                                              |
| Inference → accounting              | A request claim can settle later with a complete raw receipt. Unknown usage remains unknown; an accounting retry never runs the model.                                                                                                                                           |

During a SQL outage, new Assistant admission cannot complete its authorization
and bootstrap. A locally accepted command can outlive a failed SQL projection,
but live authority checks can still prevent provider work. Canonical tools and
publication depend on SQL. Provisional output already emitted can remain
visible while persistence catches up.

**Source:** [Assistant lifecycle](../../src/ai/assistant/runtime.ts),
[admission transaction](../../src/db/assistant/admission.ts),
[turn publication](../../src/db/assistant/turns.ts),
[Research dispatch](../../src/ai/research/runs/dispatch.ts),
[delivery repository](../../src/db/activity/repository.ts), and
[usage repository](../../src/db/usage/repository.ts).
For operational diagnosis, see [incident recovery](../operations/incident-recovery.md).
