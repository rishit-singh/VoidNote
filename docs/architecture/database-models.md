# Database models

Postgres owns workspace records, publication, command identity and background
work. [Drizzle](../../drizzle.config.ts) manages the public schema through
[`src/db`](../../src/db/schema.ts) and versioned [migrations](../../drizzle).
Supabase owns `auth.users`; the application references it without managing it.
The application tables use row-level security and a trusted server connection.
Browser clients use authenticated endpoints; repositories still check live
membership, ownership, deletion and revision state. A foreign key proves a
referenced row exists, even if the row is revoked or tombstoned.

Most record IDs are scoped by `workspace_id`. Join on the full declared key,
including the thread or run where the foreign key requires it. Columns
described below as lineage, references inside JSONB, or storage pointers may
require repository validation. A Drizzle `$type` only describes the TypeScript
shape; runtime parsers and explicit SQL checks enforce different parts of the
contract. Check the owning repository before writing or reading a stored JSONB
document as a public DTO.

The ER diagrams show selected **database foreign keys**. Solid edges
participate in the child's primary key; dotted edges are still foreign keys.
The diagrams omit some workspace and actor edges for readability. The separate
flowchart shows application-level relationships.

## Identity, notes and people

The [workspace repository](../../src/db/repository.ts) bootstraps the account,
workspace and owner membership in one transaction. Only an active membership
in a live workspace can authorize reads and writes. Notes, people and their
retained revisions are the source for the editor, workspace list and profile
views.

```mermaid
erDiagram
  AUTH_USERS ||--o| USER_PROFILES : identifies
  USER_PROFILES ||..o| WORKSPACES : owns
  USER_PROFILES ||--o{ WORKSPACE_MEMBERSHIPS : joins
  WORKSPACES ||--o{ WORKSPACE_MEMBERSHIPS : includes
  WORKSPACES ||--o{ NOTES : contains
  WORKSPACES ||--o{ PEOPLE : contains
  WORKSPACES ||--o| NOTE_TITLE_COUNTERS : allocates
  WORKSPACE_MEMBERSHIPS |o..o{ PEOPLE : links_account
  PEOPLE ||--o| CONTACT_DETAILS : extends
  COMMAND_RECEIPTS ||..o| DOMAIN_EVENTS : records_change
  DOMAIN_EVENTS ||..o| OUTBOX : queues
```

| Table                   | Identity, lifecycle and consumers                                                                                                                                                                                                                                                                                                             |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user_profiles`         | Primary key is the verified Supabase user ID; deletion of its referenced auth user is restricted. Email is optional account metadata, not the account key. Session bootstrap upserts the row.                                                                                                                                                 |
| `workspaces`            | UUID primary key and unique owner account. `deleted_at` gates access without invalidating retained references.                                                                                                                                                                                                                                |
| `workspace_memberships` | `(workspace_id, user_id)` identifies an `owner` or `member`; `revoked_at` is checked even when actor FKs still resolve.                                                                                                                                                                                                                       |
| `notes`                 | Workspace + note ID, positive revision, default branch, tombstone, and unique non-null import key per workspace. `transcript` stores authored note text. The old `legacy_utterances` JSONB/import timestamps survive without becoming the current recording transcript; active-list and literal title-prefix indexes support workspace reads. |
| `note_title_counters`   | One positive counter per workspace. Atomic allocation uses its own row; note renames and deletions do not recycle a title number.                                                                                                                                                                                                             |
| `people`                | Workspace + person ID, positive revision, default branch and tombstone. An optional account link must reference a same-workspace membership; only one active person can link to a given account in that workspace. A person can exist without an account.                                                                                     |
| `contact_details`       | One optional extension per person, with organization, role, links JSONB and its own positive revision. Reads can represent the absence of a row as contact revision `0`.                                                                                                                                                                      |
| `contact_receipts`      | Workspace + operation ID records the person, actor, exact-input fingerprint and result JSONB. The [contact repository](../../src/db/contacts.ts) writes the receipt with the revision-checked mutation.                                                                                                                                       |
| `command_receipts`      | Workspace + command ID claims a note/person mutation with actor and fingerprint; the result JSONB is filled before commit. Exact replay returns the saved result; different intent conflicts.                                                                                                                                                 |
| `domain_events`         | Workspace + event ID and unique entity/branch/revision sequence; at most one event per command. Typed note or person FKs and the result JSONB preserve history.                                                                                                                                                                               |
| `outbox`                | At most one row per domain event, with attempts, availability and completion. This is the note/person change outbox, separate from application-event delivery.                                                                                                                                                                                |

Note/person mutations, completed receipts and any resulting history and outbox
rows commit together; a no-op can still have a receipt. See the
[command receipt contract](../command-receipt-claims.md). Contact and
[profile writes](../../src/db/assistant/profiles.ts) preserve the separate
person/contact revisions and protect user-authored fields.

## Recording, transcript and note Summary

The [recording repository](../../src/db/recording-repository.ts) enforces one
live recording per note with a transaction-scoped lock and a check for existing
audio. The recording table's three-column unique key supports the processing
foreign key; it isn't a uniqueness constraint on the note alone. Audio chunks
are recovered from browser IndexedDB. Uploaded audio and raw provider artifacts
live in private R2; Postgres stores the references and state used to authorize
playback and background processing.

```mermaid
erDiagram
  NOTES ||..o{ RECORDINGS : stores_metadata
  RECORDINGS ||..o| PROCESSING_RUNS : has_logical_run
  RECORDINGS ||..o{ RECORDING_EVENTS : records
  PROCESSING_RUNS |o..o{ RECORDING_EVENTS : contextualizes
  PROCESSING_RUNS ||--o| PROCESSING_OUTBOX : dispatches
  PROCESSING_RUNS ||..o{ TRANSCRIPT_UTTERANCES : finalizes
  PROCESSING_RUNS ||..o{ TRANSCRIPT_SEGMENTS : projects
  TRANSCRIPT_UTTERANCES ||..o{ TRANSCRIPT_SEGMENTS : anchors
  TRANSCRIPT_SEGMENTS |o..o{ TRANSCRIPT_SEGMENTS : parent_of
  PEOPLE |o..o{ TRANSCRIPT_SEGMENTS : attributes
  PROCESSING_RUNS ||..o{ TRANSCRIPT_CORRECTIONS : revises
  TRANSCRIPT_CORRECTIONS |o..o{ TRANSCRIPT_CORRECTIONS : undo_target
  TRANSCRIPT_CORRECTIONS ||--o| TRANSCRIPT_CORRECTION_OUTBOX : queues
  TRANSCRIPT_CORRECTIONS ||..o{ TRANSCRIPT_SAMPLE_CANDIDATES : proposes
  TRANSCRIPT_SEGMENTS ||..o{ TRANSCRIPT_SAMPLE_CANDIDATES : locates
  PROCESSING_RUNS ||..o{ ANALYSIS_JOBS : supplies
  NOTES ||..o{ ANALYSIS_JOBS : requests
  ANALYSIS_JOBS ||..o| NOTE_SUMMARIES : publishes
  ANALYSIS_JOBS ||--o| SUMMARY_CANCELLATION_CLEANUP : queues
  NOTE_SUMMARIES ||--o{ SUMMARY_RESEARCH_TARGETS : derives
```

| Table                          | Identity, lifecycle and consumers                                                                                                                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recordings`                   | Workspace + recording ID with exact note and actor. Stores private object key, SHA-256, MIME, bytes and duration; SQL bounds size and duration. `upload_pending` becomes `ready` after verified upload.                                                                                                 |
| `processing_runs`              | One logical run per workspace/recording, with unique non-null provider job ID. The recording FK includes the note. Pinned config JSONB, raw R2 pointer, transcript generation and submission state distinguish queued, submitted, uncertain and terminal work.                                          |
| `recording_events`             | Workspace + event ID logs recording lifecycle; run is optional.                                                                                                                                                                                                                                         |
| `processing_outbox`            | One dispatch row per processing run; pending selection uses the missing dispatch timestamp. The request, lifecycle event and dispatch intent commit together.                                                                                                                                           |
| `transcript_utterances`        | Immutable finalized provider evidence, unique by run and sequence as well as by ID. Timestamp bounds are checked; the provider speaker label is run-local, not a person ID.                                                                                                                             |
| `transcript_segments`          | Editable projection referencing a same-run utterance and optional same-run parent, with active order unique by run/sequence/order key. SQL checks time/order, assignment, review and revision states. Retired segments retain lineage for playback, comparisons and Undo.                               |
| `transcript_corrections`       | Unique command ID per workspace; actor, fingerprint, kind, before/after JSONB and bounded snapshot/count. Undo references a correction in the same run.                                                                                                                                                 |
| `transcript_sample_candidates` | Workspace + correction + segment, with same-run constraints and a person FK. Bounded time range and candidate/confirmed/invalidated state let later edits invalidate a sample without overwriting the provider utterance.                                                                               |
| `transcript_correction_outbox` | At most one row per correction with attempts and completion, written with the correction and segment changes. The [correction repository](../../src/db/transcript-correction-repository.ts) owns materialization, revisions and Undo.                                                                   |
| `analysis_jobs`                | Workspace + job ID and a unique command per workspace; note and run FKs, actor, source generation and pinned policy JSONB. The nullable context JSONB points to a checksum-bound R2 snapshot. Status and dispatch timestamps are separate; the job remains its own dispatch intent.                     |
| `note_summaries`               | Workspace + summary ID, unique per job and per positive note version. Source, analysis, provenance and optional research candidates are JSONB. The snapshot ID identifies the evidence used for citations, resolved via the job's pinned context.                                                       |
| `summary_cancellation_cleanup` | One row per canceled job with check and completion timestamps; the scheduler can reconcile runtime termination independently of inference enablement.                                                                                                                                                   |
| `summary_research_targets`     | Workspace + summary + key records person/claim/assignment/coverage targets with admission or coverage status and an optional run FK. Candidate/person keys, pinned request and policy can live in JSONB; unresolved subjects and blocked admissions remain visible without inventing a person/run link. |

The [analysis repository](../../src/db/analysis/repository.ts) checks current
source and profile revisions at publication, serializes note versions, and
commits the Summary, successful job state and application event together.
The [Summary research subscriber](../../src/db/research/summary-admission.ts)
then records and admits eligible targets as a separate operation.

## Assistant, derived history and profile evidence

Ask supports standalone threads and threads associated with a note. The
[Assistant repository](../../src/db/assistant/index.ts) owns the canonical
history. With native acceptance, the thread Durable Object can acknowledge a
turn before SQL projection; later, the [admission repository](../../src/db/assistant/admission.ts)
writes the turn and its ordered user message atomically. Final saved messages
use [live source and lifecycle checks](../../src/db/assistant/turns.ts).
The provisional stream, local acceptance/rejection archive and canonical
SQL history are distinct views of the operation.

```mermaid
erDiagram
  NOTES |o..o{ ASSISTANT_THREADS : scopes
  ASSISTANT_THREADS ||..o{ ASSISTANT_TURNS : accepts
  ASSISTANT_TURNS ||..o{ ASSISTANT_MESSAGES : orders
  ASSISTANT_THREADS ||..o{ CONVERSATION_SUMMARY_JOBS : condenses
  ASSISTANT_THREADS ||--o| CONVERSATION_SUMMARY_SCANS : checks
  ASSISTANT_TURNS |o..o{ ASSISTANT_ARTIFACTS : originates
  ASSISTANT_ARTIFACTS ||--o| ASSISTANT_ARTIFACT_PUBLICATIONS : exports
  ASSISTANT_MEMORIES ||--o{ ASSISTANT_MEMORY_REVISIONS : audits
  ASSISTANT_OPERATION_RECEIPTS ||..o| ASSISTANT_MEMORY_REVISIONS : acknowledges
  PEOPLE |o..o{ ASSISTANT_MEMORIES : subject_of
  PEOPLE ||..o{ ASSISTANT_PROFILE_CHANGES : changes
  ASSISTANT_TURNS |o..o{ ASSISTANT_PROFILE_CHANGES : originates
```

| Table                             | Identity, lifecycle and consumers                                                                                                                                                                                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assistant_threads`               | Workspace + thread ID, actor-owned, with optional note FK. The workspace/thread/actor unique key also scopes turns and summary jobs.                                                                                                                                             |
| `assistant_turns`                 | Workspace + turn/command ID and exact fingerprint; one queued or running SQL turn per thread. Stores bounded input and policy JSONB, optional trace carrier, output fingerprint and dispatch/cancellation state.                                                                 |
| `assistant_messages`              | Workspace + message ID; one message per turn/role and unique positive sequence per thread. The FK includes the thread. JSONB tool records and sources support the transcript, receipt-backed history and cited reply.                                                            |
| `conversation_summary_jobs`       | Workspace + job ID and one job per thread/cutoff. Stores bounded immutable messages, source refs and policy JSONB for a fixed sequence window. Completion yields derived text for Ask context; stale and failed jobs don't replace history.                                      |
| `conversation_summary_scans`      | One `checked_at` cursor per thread, used by the [conversation summary repository](../../src/db/conversation-summaries/repository.ts) to rotate candidate checks.                                                                                                                 |
| `assistant_memories`              | Actor-scoped workspace + memory ID, optionally linked to a person. Positive revision, expiry/invalidation state, provenance category and source JSONB govern authorized recall.                                                                                                  |
| `assistant_memory_revisions`      | Workspace + memory + revision; one revision per operation. Bounded before/after JSONB and reason retain the lifecycle and point to the atomic operation receipt.                                                                                                                 |
| `assistant_operation_receipts`    | Workspace + operation ID with actor, kind, fingerprint and logical result ID. The [knowledge repository](../../src/db/assistant/knowledge.ts) records memory/artifact mutations and replay receipts together; the result ID is polymorphic.                                      |
| `assistant_artifacts`             | Workspace + artifact ID, actor, optional originating turn, and a required note for non-file artifacts. Stores bounded text/plain or text/markdown content, revision and source JSONB.                                                                                            |
| `assistant_artifact_publications` | One row per artifact and a unique R2 object key, with SHA-256, retry attempts and publication/cancellation markers. The [publisher](../../src/db/assistant/publications.ts) reconciles the private file without holding the domain transaction open for R2.                      |
| `assistant_profile_changes`       | Change UUID with workspace/person/actor and optional turn. Bounded fields/sources JSONB, expected and resulting revisions, executor, and fingerprint preserve field lineage. Partial unique indexes fence agent/workflow operation replay and nonempty contact-revision changes. |

Published person findings can enter [the same memory lifecycle](../../src/db/assistant/research-memory.ts)
through the research event subscriber. This does not overwrite authored contact
fields. Source handles, roles and support are resolved at read/write boundaries;
a transcript speaker and the person a finding is about may be different.

## Research

[`research/runs.ts`](../../src/db/research/runs.ts) owns investigation records
and their status, report and source projections. The
[V3 publication transaction](../../src/db/research/agent-publication.ts)
commits findings, report, application event and publication receipt together.
`completed` means a report was persisted; `insufficient-evidence` is a report
quality, distinct from execution failure.

```mermaid
erDiagram
  NOTES |o..o{ RESEARCH_RUNS : scopes
  PEOPLE |o..o{ RESEARCH_RUNS : subject_of
  ASSISTANT_TURNS |o..o{ RESEARCH_RUNS : originates
  RESEARCH_RUNS |o..o{ SUMMARY_RESEARCH_TARGETS : follows
  RESEARCH_RUNS ||..o{ RESEARCH_RUN_COMMANDS : acknowledges
  RESEARCH_RUNS ||--o{ RESEARCH_RUN_QUESTIONS : asks
  RESEARCH_RUNS ||--o{ RESEARCH_RUN_DISCOVERIES : discovers
  RESEARCH_RUNS ||--o{ RESEARCH_RUN_SOURCES : snapshots
  RESEARCH_RUN_QUESTIONS ||..o{ RESEARCH_RUN_FINDINGS : answers
  RESEARCH_RUN_FINDINGS ||--o{ RESEARCH_RUN_FINDING_EVIDENCE : cites
  RESEARCH_RUN_SOURCES ||--o{ RESEARCH_RUN_FINDING_EVIDENCE : anchors
  RESEARCH_RUNS ||--o{ RESEARCH_AGENT_OPERATIONS : claims
  RESEARCH_BATCHES ||..o{ RESEARCH_COMMANDS : acknowledges
  RESEARCH_BATCHES ||--o{ RESEARCH_ITEMS : groups
  PEOPLE ||--o{ RESEARCH_ITEMS : subject_of
```

| Table                           | Identity, lifecycle and consumers                                                                                                                                                                                                                                       |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `research_runs`                 | Workspace + run ID. Optional turn, note and person associations; a resolved person uses pinned person/contact revisions. Bounded payload, policy and report JSONB; SQL requires a report exactly for `completed`. Stage, status and cancellation dispatch are separate. |
| `research_run_commands`         | Workspace + command ID, actor and exact payload JSONB map retries to the accepted run.                                                                                                                                                                                  |
| `research_run_questions`        | Workspace + run + question ID with ordered index, operation ID, outcome, submission state and bounded inference-result JSONB. Historical question-level checkpoints retain optional observed usage.                                                                     |
| `research_run_discoveries`      | Workspace + run + ordinal (`0` or `1`), with a stable operation ID, query/state, bounded candidates JSONB and nullable observed credits. Supports the persisted discovery checkpoints of the run workflow.                                                              |
| `research_run_sources`          | Workspace + run + source ID. Requested and canonical URLs, retrieval time, digest, disposition and bounded snapshot text support source reuse and exact evidence selection. `origin_source_id` is logical lineage, not a source FK.                                     |
| `research_run_findings`         | Workspace + run + finding ID with a same-run question FK, outcome, optional evidence classification, and citation JSONB.                                                                                                                                                |
| `research_run_finding_evidence` | Keyed by workspace, run, finding, source and start offset. Same-run FKs bind both ends; the repository validates exact excerpts and UTF-16 offsets against the source. SQL checks nonnegative ordered offsets and relation (`supports`, `contradicts`, or `premise`).   |
| `research_agent_operations`     | Workspace + run + operation ID; bounded payload/result/usage JSONB. `pending` can be claimed once; `submitted` or `uncertain` retains dispatch identity. Completed operations can be read back without repeating provider I/O. Usage settlement has its own timestamp.  |
| `research_batches`              | Earlier person-batch execution model: workspace + batch ID, actor, bounded request/policy JSONB and cancellation timestamp.                                                                                                                                             |
| `research_items`                | One row per batch/person. Pinned profile/contact revisions and generation, deadline and status fence work; request/contact, source, fact and discovery JSONB retain historical results. Partial/completed items remain available to profile evidence reads.             |
| `research_commands`             | Workspace + request ID maps exact request JSONB and actor to the earlier batch, with a batch FK. The [batch repository](../../src/db/research/repository.ts) retains its own lifecycle.                                                                                 |

## Activity and connectors

An [application event and its subscriber rows](../../src/db/activity/repository.ts)
are appended inside the owning domain transaction. The
[delivery runtime](../../src/events/runtime.ts) claims by lease and maps events
to Activity, automatic note Summary, Summary research or published research
memory. The recipient feed is saved; real-time wakeups are hints.

```mermaid
erDiagram
  WORKSPACES ||--o{ APPLICATION_EVENTS : records
  APPLICATION_EVENTS ||..o{ EVENT_DELIVERIES : fans_out
  APPLICATION_EVENTS ||--o{ ACTIVITY_NOTIFICATIONS : projects
  WORKSPACE_MEMBERSHIPS ||--o{ ACTIVITY_NOTIFICATIONS : receives
  WORKSPACE_MEMBERSHIPS ||--o{ CONNECTOR_CONNECTIONS : connects
  WORKSPACE_MEMBERSHIPS ||..o{ CONNECTOR_LINK_RECEIPTS : links
  WORKSPACE_MEMBERSHIPS ||..o{ CONNECTOR_OPERATION_RECEIPTS : shares
```

| Table                          | Identity, lifecycle and consumers                                                                                                                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `application_events`           | Workspace + event ID; versioned, bounded typed payload JSONB and optional trace carrier. Domain IDs within the payload are logical references.                                                                                                                                                          |
| `event_deliveries`             | Delivery UUID and one row per workspace/event/subscriber. Pending/running/completed/failed status, lease, attempts and availability track independent subscribers. Queue messages address the persisted delivery.                                                                                       |
| `activity_notifications`       | Workspace + recipient + event; same-workspace FKs for membership and event. Sequence supports feed traversal, and visibility/read time distinguish presentation from delivery.                                                                                                                          |
| `connector_connections`        | One workspace/actor/provider connection with a globally unique non-null connected account ID. Connection state describes the saved Slack account, separate from link and send receipts.                                                                                                                 |
| `connector_link_receipts`      | Workspace + operation ID, fingerprint and origin; partial uniqueness limits one in-flight link per actor/workspace. Terminal linkage, failure or uncertainty is stored with completion evidence.                                                                                                        |
| `connector_operation_receipts` | Workspace + operation ID; partial uniqueness limits one in-flight share per workspace/provider. Stores brief and channel identity, status, and optional provider IDs/message URL. `brief_id` is a logical artifact link validated by the [connector repository](../../src/db/connectors/repository.ts). |

## Usage and legacy allowances

Usage receipts authorize no replay: a record with missing totals keeps the
original submission identity. The [usage repository](../../src/db/usage/repository.ts)
coordinates current and legacy receipt checks, writes nonnegative observations
idempotently and preserves unknowns. See [Inference and usage](inference-and-usage.md)
for provider and runtime ownership.

```mermaid
erDiagram
  WORKSPACES ||--o{ INFERENCE_USAGE : accounts
  WORKSPACES ||--o{ SERVICE_USAGE : accounts
  INFERENCE_RATES ||..o{ INFERENCE_BUDGETS : prices
  INFERENCE_BUDGETS ||..o{ INFERENCE_RECEIPTS : reserves
  INFERENCE_RATES ||..o{ INFERENCE_RECEIPTS : pins_model
  ANALYSIS_JOBS ||--o| SUMMARY_INFERENCE_RESERVATIONS : held
  SUMMARY_INFERENCE_BUDGETS ||..o{ SUMMARY_INFERENCE_RESERVATIONS : funded
  SERVICE_BUDGETS ||..o{ SERVICE_BUDGET_OPERATIONS : reserved
```

| Table                            | Identity, lifecycle and consumers                                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `inference_usage`                | Workspace + request ID, model and request bounds. Both observed token counts and settlement timestamp are null until complete totals are recorded.                                   |
| `service_usage`                  | Workspace + provider + operation ID for Firecrawl or Composio. Estimate is optional. Observed units and settlement are recorded together; the units can exceed the estimate.         |
| `inference_rates`                | Historical rate-version UUID, provider, model and USD pricing per million input/output tokens. Version/model unique key pins the rate used by historical receipts.                   |
| `inference_budgets`              | Historical workspace + budget ID with rate FK, approval/revocation and bounded monetary counters.                                                                                    |
| `inference_receipts`             | Historical workspace + request ID, pinned model/rate and composite workspace/budget/rate FKs, reserved and optional settled amounts and tokens.                                      |
| `summary_inference_budgets`      | Earlier per-model allowance UUID with positive limit/reservation, bounded outstanding reservation and settled microdollars.                                                          |
| `summary_inference_reservations` | Earlier workspace + analysis job reservation with budget FK, estimated amount and optional input bound. Settlement requires token totals and actual microdollars together.           |
| `service_budgets`                | Earlier workspace + provider + budget ID; reserved plus settled service units must stay within the limit.                                                                            |
| `service_budget_operations`      | Earlier workspace + provider + operation ID with a composite budget FK. Preserves the old hold and settlement evidence; the historical constraint caps actual units at the estimate. |

## Links maintained outside SQL foreign keys

```mermaid
flowchart LR
  J["analysis_jobs.context"] -.->|checksum and object key| R["Private R2 Summary snapshot"]
  S["note_summaries.snapshot_id"] -.->|evidence resolved through job| R
  A["assistant_operation_receipts.result_id"] -.->|operation kind selects target| M["Memory or artifact"]
  C["connector_operation_receipts.brief_id"] -.->|authorized saved brief| F["assistant_artifacts"]
  O["research_agent_operations.operation_id"] -.->|execution supplies receipt identity| U["inference_usage or service_usage"]
  P["Published person finding"] -.->|validated memory provenance| N["assistant_memories"]
```

These links are checked by application code. For example, a summary's snapshot is
loaded by the exact R2 key and checked against its pinned checksum and source
revisions; a saved SQL pointer alone cannot establish object availability.
