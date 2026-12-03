# Architecture

The [engineering walkthrough](engineering-walkthrough.md) introduces the system
from the browser. These guides explain its individual parts:

| Topic                                      | Guide                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Services, storage, and interfaces          | [System overview](system-overview.md), [state ownership](state-ownership.md), [database models](database-models.md)             |
| Agent entry points and versioned contracts | [Agent architecture](agent-architecture.md), [Assistant runtime](assistant-runtime.md)                                          |
| Chat acknowledgements and consistency      | [Admission and write-back](admission-and-writeback.md), [recovery and idempotency](recovery-and-idempotency.md)                 |
| Grounding and mutations                    | [Tools and context](tools-and-context.md)                                                                                       |
| Recording to persistent knowledge          | [Recording and transcription](recording-and-transcription.md), [Summary](summary-workflow.md), [Research](research-workflow.md) |
| Asynchronous work                          | [Events and reconciliation](events-and-reconciliation.md)                                                                       |
| Evidence of what ran                       | [Inference and usage](inference-and-usage.md), [observability](observability.md)                                                |
| Costs of the design                        | [Engineering trade-offs](engineering-tradeoffs.md)                                                                              |

These guides describe the checked-in implementation. Environment-specific
availability comes from [configuration](../../wrangler.jsonc); hosted behavior
also depends on deployed versions and configured credentials.
