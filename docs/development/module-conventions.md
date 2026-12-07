# Module conventions

Organize by domain, then by responsibility. A single cohesive file is a valid
module. When a domain spans several files, expose its intended public API
explicitly. Internal consumers import siblings directly; pure contracts and
Node-compatible consumers stay off Worker-only entry points. Preserve the
framework routes and Worker exports that act as external entry points.

## Operational interfaces

Newly migrated application and persistence modules expose a default domain API.
The domain supplies context; operation names describe the responsibility:

```ts
import ask from "@/server/ask";
import session from "@/server/session";

await ask.read.history({ principal, workspaceId, threadId });
await session.read({ principal });
```

Use named composition such as `const ask = { read, commands }; export default ask`. Cohesive
single-operation files can default-export a named function. Keep named types,
schemas, React hooks and framework/Worker exports. The default-export rule applies
only to adopted operational entry points, not every TypeScript file.

Routes adapt transport. Application operations own orchestration. Persistence
modules accept the caller's scoped database/transaction and own SQL, source fences
and atomic receipts. A cross-domain transaction must use the persistence public
API, not an application module that opens a second connection.

Preserve named compatibility exports for existing callers during migration;
remove them when those callers and test mocks have migrated. Do not add forwarding
functions, empty directory layers or interface types that only duplicate inferred
types. A module-level API object must never capture a live database client.

| Name                    | Responsibility                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Contract**            | Validated wire shape or persisted protocol, including its version. Model-facing schemas and public HTTP DTOs can differ.                                            |
| **Definition / policy** | Agent identity, model, prompt or skills, permitted capabilities, and execution limits. Configuration selects defaults for new work; execution resolves a saved pin. |
| **Runtime**             | Owns the lifecycle, hooks, transitions, and execution fences. It may implement native Think or Agents SDK methods.                                                  |
| **Composition**         | Wires real bindings, providers, services, and instrumentation into a runtime. A test can supply narrower implementations at the same seam.                          |
| **Dispatch**            | Resolves the durable identity, asks the existing execution owner to start or cancel, and reconciles dispatch acknowledgement.                                       |
| **Workflow**            | Cloudflare's persisted multi-step execution boundary; step names and checkpoint payloads are compatibility contracts.                                               |
| **Context**             | Selective, bounded and authorized retrieval or projection of evidence. Readers preserve coverage, identity, revisions, and cursor scope.                            |
| **Tools**               | Model-facing names, inputs, descriptions, and registration under the pin. The runtime fences execution; domain implementations perform the effect.                  |
| **Service / ports**     | An application operation and its callable contract. Use explicit arguments and narrow dependencies. Authorize live at the effect boundary.                          |
| **Repository**          | Scoped persistence and transaction invariants, including locks, revisions, receipts and canonical publication.                                                      |
| **Transport**           | HTTP, streaming, or RPC adaptation with its transport-specific bounds and access checks. A streaming acknowledgement is not a database commit.                      |

For a new capability, start with its policy and versioned tool input under the
owning `src/ai/<domain>` directory. Put reusable public DTOs in
`src/contracts/<domain>`, application entry points in `src/server/<domain>`,
and persistence in `src/db/<domain>`. Place focused regressions in the existing
Worker or database suite for that domain. Document where authorization occurs,
the effect and receipt boundary, exact retry behavior, and which evidence reaches
the model. Avoid adding another queue, store, or lifecycle abstraction when
the native runtime already owns the work.

## Find the current implementation

```text
src/ai/
  assistant/
    runtime.ts, state.ts, publication.ts, admission-history.ts
    context/    retrieval, history, history-cache, evidence, references, research-facts
    services/   ports, implementation
    tools/      index, current, historical, operation-id
    skills/     pinned skill definitions
    output.ts, usage.ts
  assistant-runtime.ts       Worker composition and SQL-backed recovery scan
  assistant-output.ts        Worker WebSocket bridge
  assistant-artifacts.ts     independent R2 artifact publication
  summary/                   recording analysis dispatch, workflow, and publication
  research/
    agent/                   native investigation and historical DO execution
    runs/                    run dispatch and workflow-v1 fallback
  conversation-summaries/    separate conversation history compaction
  context/, inference/, jobs/, runtime/    shared infrastructure
```

| Previous path under `src/ai/`                                       | Owning path now                                                                                                                                                                                                            |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assistant/agent.ts`                                                | [`assistant/runtime.ts`](../../src/ai/assistant/runtime.ts); serialized state and response preparation are in [`state.ts`](../../src/ai/assistant/state.ts) and [`publication.ts`](../../src/ai/assistant/publication.ts). |
| `assistant-context.ts` and `assistant-research-facts.ts`            | [`assistant/context/retrieval.ts`](../../src/ai/assistant/context/retrieval.ts) and [`research-facts.ts`](../../src/ai/assistant/context/research-facts.ts).                                                               |
| `assistant/{evidence,history,thread-context,runtime-references}.ts` | [`assistant/context/`](../../src/ai/assistant/context/) as `evidence.ts`, `history.ts`, `history-cache.ts`, and `references.ts`.                                                                                           |
| `assistant-services.ts` and `assistant/services.ts`                 | [`assistant/services/implementation.ts`](../../src/ai/assistant/services/implementation.ts) and [`ports.ts`](../../src/ai/assistant/services/ports.ts).                                                                    |
| `assistant/tools.ts`                                                | [`assistant/tools/index.ts`](../../src/ai/assistant/tools/index.ts) resolves the pin; `current.ts`, `historical.ts`, and `operation-id.ts` own their respective contracts.                                                 |
| `research/agent/agent.ts`                                           | [`research/agent/investigation.ts`](../../src/ai/research/agent/investigation.ts) owns the native investigator. [`research/agent/runtime.ts`](../../src/ai/research/agent/runtime.ts) composes its Worker dependencies.    |

Thin re-exports preserve the prior import paths. Use the owning modules for
new imports. Remove a compatibility module only after its consumers migrate
and both Worker and Node-compatible entry points still package. Historical
execution pins have a separate retirement bar: active DO and SQL work,
saved checkpoints, receipts, and supported replay must all be accounted for.

## Enforcement

`bun run lint:modules` runs the resolved import check and its CLI fixture. The
[boundary policy](../../scripts/module-boundary-policy.ts) lists the adopted
Assistant, Summary, and Analysis modules and their public entry points. The
checker resolves aliases, relative paths, re-exports, type imports and literal
dynamic imports. Type imports still follow visibility rules; only runtime edges
enter the cycle check. Computed imports and bare CommonJS `require()` are
outside this check.

Migrate a legacy caller through a declared public entry point and remove its
exact exception in the same change. The check fails for new violations and for
exceptions whose dependency no longer violates a rule. Keep browser/server
restrictions in ESLint; module adoption can expand in focused slices.
