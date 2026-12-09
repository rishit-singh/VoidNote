export type BoundaryRule = "private-import" | "own-barrel" | "runtime-cycle";

export type DependencyKind = "import" | "re-export" | "dynamic import" | "type" | "type re-export";

type ModuleBoundary = {
  root: string;
  publicFiles: readonly string[];
};

type LegacyGroup = {
  rule: BoundaryRule;
  owner: string;
  removeWhen: string;
  edges: readonly [from: string, to: string, kind?: DependencyKind][];
};

// Only listed files are public. Other indexes can organize an owner's internals.
export const moduleBoundaries: readonly ModuleBoundary[] = [
  {
    root: "src/ai/assistant",
    // History and publication projections can run without loading the Worker runtime.
    publicFiles: ["index.ts", "admission-history.ts", "publication.ts"],
  },
  {
    root: "src/ai/summary",
    // Evaluation and admission callers need Node-compatible surfaces independently of the Worker.
    publicFiles: ["index.ts", "instructions.ts", "notification.ts"],
  },
  {
    root: "src/contracts/analysis",
    // Versioned summary readers and research admission share these pure contracts.
    publicFiles: ["index.ts", "research-targets.ts", "summaries.ts"],
  },
  {
    root: "src/contracts/assistant",
    // Independent durable-admission, lineage, and streaming wire contracts.
    publicFiles: ["index.ts", "admission.ts", "lineage.ts", "output.ts", "publication.ts"],
  },
  { root: "src/db/analysis", publicFiles: ["index.ts"] },
  { root: "src/db/assistant", publicFiles: ["index.ts"] },
  { root: "src/server/summary", publicFiles: ["index.ts"] },
  { root: "src/server/ask", publicFiles: ["index.ts"] },
  { root: "src/lib/transcript", publicFiles: ["index.ts"] },
];

// Rows default to an ordinary runtime import. Paths are resolved repo-relative
// filenames; changing an alias or a line number does not renew the exception.
export const legacyBoundaries: readonly LegacyGroup[] = [
  {
    rule: "private-import",
    owner: "Assistant composition",
    removeWhen: "Migrate and retire the old Assistant composition and context import paths.",
    edges: [
      ["src/ai/assistant-context.ts", "src/ai/assistant/context/retrieval.ts", "re-export"],
      [
        "src/ai/assistant-research-facts.ts",
        "src/ai/assistant/context/research-facts.ts",
        "re-export",
      ],
      ["src/ai/assistant-runtime.ts", "src/ai/assistant/usage.ts"],
      ["src/ai/assistant-services.ts", "src/ai/assistant/services/implementation.ts", "re-export"],
    ],
  },
  {
    rule: "own-barrel",
    owner: "Assistant contracts",
    removeWhen: "Put the shared source and send-receipt schemas behind direct sibling imports.",
    edges: [
      ["src/contracts/assistant/admission.ts", "src/contracts/assistant/index.ts"],
      ["src/contracts/assistant/lineage.ts", "src/contracts/assistant/index.ts"],
    ],
  },
  {
    rule: "private-import",
    owner: "Assistant persistence",
    removeWhen: "Give shared authorization, source validation and fingerprinting a neutral owner.",
    edges: [
      ["src/db/contacts.ts", "src/db/assistant/shared.ts"],
      ["src/db/connectors/repository.ts", "src/db/assistant/shared.ts"],
      ["src/db/conversation-summaries/repository.ts", "src/db/assistant/shared.ts"],
    ],
  },
  {
    rule: "private-import",
    owner: "Inference and Summary",
    removeWhen: "Place usage and capacity logic with their shared owner and migrate the callers.",
    edges: [
      ["src/ai/inference/index.ts", "src/ai/summary/usage.ts", "re-export"],
      ["src/ai/inference/scoped-usage.ts", "src/ai/summary/usage.ts"],
      ["src/ai/runtime/budget.ts", "src/ai/summary/preparation.ts"],
    ],
  },
  {
    rule: "private-import",
    owner: "Analysis persistence",
    removeWhen:
      "Expose analysis source/claim operations through the public API and decouple validation.",
    edges: [
      ["src/db/summary-budget.ts", "src/db/analysis/repository.ts"],
      ["src/db/analysis/repository.ts", "src/ai/summary/draft.ts"],
      ["src/db/analysis/repository.ts", "src/ai/summary/preparation.ts"],
    ],
  },
  {
    rule: "private-import",
    owner: "Summary operations",
    removeWhen: "Route Research and the evaluator through supported Node-compatible Summary APIs.",
    edges: [
      ["src/server/research/operations.ts", "src/ai/summary/service.ts"],
      ["scripts/evaluate-summary.ts", "src/ai/summary/output.ts"],
    ],
  },
  {
    rule: "private-import",
    owner: "Assistant persistence tests",
    removeWhen:
      "Migrate each assertion to the repository API or move isolated helper tests to the owner.",
    edges: [
      ["tests/db/assistant-profiles.test.ts", "src/db/assistant/shared.ts"],
      ["tests/db/assistant-validation.test.ts", "src/db/assistant/shared.ts"],
      ["tests/db/research-memory.test.ts", "src/db/assistant/shared.ts"],
      ["tests/db/research-memory.test.ts", "src/db/assistant/knowledge.ts"],
      ["tests/db/research-memory.test.ts", "src/db/assistant/research-memory.ts"],
      ["tests/db/research-memory.test.ts", "src/db/assistant/research-sources.ts"],
      ["tests/worker/research-memory-contract.test.ts", "src/db/assistant/shared.ts"],
      ["tests/worker/research-memory-contract.test.ts", "src/db/assistant/research-sources.ts"],
    ],
  },
  {
    rule: "private-import",
    owner: "Assistant runtime tests",
    removeWhen:
      "Move direct helper tests to their owner or migrate fixtures to supported runtime and tool seams.",
    edges: [
      ["tests/db/assistant-context.test.ts", "src/ai/assistant/evidence.ts"],
      ["tests/db/assistant-live-inputs.test.ts", "src/ai/assistant/tools.ts"],
      ["tests/db/assistant-skills.test.ts", "src/ai/assistant/skills/index.ts"],
      ["tests/db/assistant-skills.test.ts", "src/ai/assistant/tools.ts"],
      ["tests/db/inference-assistant-usage.test.ts", "src/ai/assistant/usage.ts", "type"],
      ["tests/worker/assistant-evidence.test.ts", "src/ai/assistant/evidence.ts"],
      ["tests/worker/assistant-history.test.ts", "src/ai/assistant/history.ts"],
      ["tests/worker/assistant-native-admission.fixture.ts", "src/ai/assistant/agent.ts"],
      [
        "tests/worker/assistant-native-admission.fixture.ts",
        "src/ai/assistant/services.ts",
        "type",
      ],
      ["tests/worker/assistant-output.fixture.ts", "src/ai/assistant/agent.ts"],
      ["tests/worker/assistant-output.fixture.ts", "src/ai/assistant/output.ts"],
      ["tests/worker/assistant-output.test.ts", "src/ai/assistant/output.ts"],
      ["tests/worker/assistant-retrieval-policy.test.ts", "src/ai/assistant/tools.ts"],
      [
        "tests/worker/assistant-runtime-references.test.ts",
        "src/ai/assistant/runtime-references.ts",
      ],
      ["tests/worker/assistant-runtime-references.test.ts", "src/ai/assistant/tools.ts"],
      ["tests/worker/assistant-runtime.fixture.ts", "src/ai/assistant/agent.ts"],
      ["tests/worker/assistant-runtime.fixture.ts", "src/ai/assistant/services.ts", "type"],
      ["tests/worker/assistant-runtime.fixture.ts", "src/ai/assistant/history.ts", "type"],
      ["tests/worker/assistant-runtime.test.ts", "src/ai/assistant/services.ts", "type"],
      ["tests/worker/assistant-runtime.test.ts", "src/ai/assistant/history.ts", "type"],
      ["tests/worker/assistant-runtime.test.ts", "src/ai/assistant/tools.ts"],
      ["tests/worker/assistant-selective-context.test.ts", "src/ai/assistant/skills/index.ts"],
      ["tests/worker/assistant-selective-context.test.ts", "src/ai/assistant/tools.ts"],
    ],
  },
  {
    rule: "private-import",
    owner: "Summary tests",
    removeWhen:
      "Use the repository/runtime APIs for integration cases and keep helper-level assertions with the owner.",
    edges: [
      ["tests/db/analysis-repository.test.ts", "src/ai/summary/service.ts"],
      ["tests/db/analysis-repository.test.ts", "src/db/analysis/repository.ts"],
      ["tests/db/summary-cancellation.test.ts", "src/ai/summary/dispatch.ts"],
      ["tests/db/summary-dispatch.test.ts", "src/ai/summary/dispatch.ts"],
      ["tests/db/summary-draft.test.ts", "src/ai/summary/draft.ts"],
      ["tests/db/summary-output.test.ts", "src/ai/summary/output.ts"],
      ["tests/db/summary-output.test.ts", "src/ai/summary/projection.ts"],
      ["tests/db/summary-prompt-registry.test.ts", "src/ai/summary/output.ts"],
      ["tests/db/summary-prompt-renderer.test.ts", "src/ai/summary/draft.ts"],
      ["tests/db/summary-prompt-renderer.test.ts", "src/ai/summary/projection.ts"],
      ["tests/db/summary-prompt-renderer.test.ts", "src/ai/summary/limits.ts"],
      ["tests/db/summary-research-targets.test.ts", "src/ai/summary/draft.ts"],
      ["tests/db/summary-research-targets.test.ts", "src/ai/summary/output.ts"],
      ["tests/db/summary-usage.test.ts", "src/ai/summary/usage.ts"],
      ["tests/worker/summary-failure.test.ts", "src/ai/summary/failure.ts"],
      ["tests/worker/summary-failure.test.ts", "src/ai/summary/output.ts"],
      ["tests/worker/summary-runtime.fixture.ts", "src/ai/summary/agent.ts"],
      ["tests/worker/summary-runtime.fixture.ts", "src/ai/summary/dispatch.ts"],
      ["tests/worker/summary-runtime.fixture.ts", "src/ai/summary/workflow.ts", "re-export"],
      ["tests/worker/summary-service.fixture.ts", "src/ai/summary/service.ts", "type"],
      ["tests/worker/summary-service.fixture.ts", "src/ai/summary/output.ts"],
      ["tests/worker/summary-service.fixture.ts", "src/ai/summary/preparation.ts"],
    ],
  },
  {
    rule: "runtime-cycle",
    owner: "Database schema",
    removeWhen: "Split the usage schema inputs out of the aggregate schema re-export.",
    edges: [
      ["src/db/schema.ts", "src/db/usage-schema.ts", "re-export"],
      ["src/db/usage-schema.ts", "src/db/schema.ts"],
    ],
  },
  {
    rule: "runtime-cycle",
    owner: "Summary usage persistence",
    removeWhen:
      "Give usage settlement one dependency direction between budgeting and the usage repository.",
    edges: [
      ["src/db/summary-budget.ts", "src/db/usage/index.ts"],
      ["src/db/usage/index.ts", "src/db/usage/repository.ts", "re-export"],
      ["src/db/usage/repository.ts", "src/db/summary-budget.ts"],
    ],
  },
  {
    rule: "runtime-cycle",
    owner: "Assistant persistence",
    removeWhen:
      "Separate common persistence helpers from the research-source verification they serve.",
    edges: [
      ["src/db/assistant/research-sources.ts", "src/db/assistant/shared.ts"],
      ["src/db/assistant/shared.ts", "src/db/assistant/research-sources.ts"],
    ],
  },
];
