import { researchRunPolicySchema } from "../../config/research-runs";
import {
  researchAgentScopeSchema,
  researchMemoryRecallInputSchema,
} from "../../contracts/research/agent";
import { WorkspaceError } from "../../contracts/workspace";
import { createUsageRepository } from "../../db/usage";
import { createResearchMemoryOperations } from "../../db/assistant";
import { loadSummaryResearchContext } from "../../ai/summary/service";
import { createResearchAgentOperationsRepository } from "../../db/research/agent-operations";
import { replayResearchAgentPublication } from "../../db/research/agent-publication";
import { createResearchRunsRepository } from "../../db/research/runs";
import type {
  ResearchAgentRunKey,
  ResearchAgentServices,
} from "../../contracts/research/execution";
import { createResearchAgentEvidenceTools } from "./evidence";
import { type ResearchRunEnvironment, withResearchRunDatabase } from "./environment";
import { reportDiagnostic } from "../../telemetry/diagnostics";

const MAX_PUBLICATION_FEEDBACK_CHARACTERS = 500;

/** Application authority is re-read for each operation, never inferred from DO state. */
export function createOperations(env: ResearchRunEnvironment): ResearchAgentServices {
  const repository = <T>(
    work: (repo: ReturnType<typeof createResearchRunsRepository>) => Promise<T>,
  ) => withResearchRunDatabase(env, (db) => work(createResearchRunsRepository(db)));

  async function execution(
    key: ResearchAgentRunKey,
    view: "assignment" | "operation" = "assignment",
  ) {
    const work = await repository((repo) => repo.loadAssignment(key));

    if (!work) {
      throw new WorkspaceError("not_found", "Research run is unavailable.");
    }

    const policy = researchRunPolicySchema.parse(work.policy);
    const origin = work.input.summaryOrigin;
    let summaryContext;

    if (origin && view === "assignment") {
      if (!env.RECORDING_ARTIFACTS || !env.HYPERDRIVE) {
        throw new WorkspaceError("service_unavailable", "Summary evidence storage is unavailable.");
      }
      const source = await loadSummaryResearchContext(
        { HYPERDRIVE: env.HYPERDRIVE, RECORDING_ARTIFACTS: env.RECORDING_ARTIFACTS },
        { id: work.actorId, email: null },
        key.workspaceId,
        origin.summaryId,
      );
      if (source.reference.snapshotId !== origin.snapshotId) {
        throw new WorkspaceError("conflict", "Research summary evidence changed.");
      }
      summaryContext = {
        summary: source.summary,
        snapshotId: origin.snapshotId,
        claims:
          source.researchTargets?.claims.filter((claim) => origin.targetKeys.includes(claim.key)) ??
          [],
      };
    }

    const scope = researchAgentScopeSchema.parse({
      workspaceId: key.workspaceId,
      runId: key.runId,
      actorId: work.actorId,
      operationId: key.runId,
      question: work.input.question,
      questions: work.questions,
      noteId: work.input.noteId ?? null,
      personId: work.input.personId ?? null,
      ...(summaryContext ? { summaryContext } : {}),
      sourceUrls: work.input.sourceUrls,
      discoverSources: work.input.discoverSources,
      timeframe: work.input.timeframe ?? { mode: "unspecified" },
      maxAgeDays: policy.maxSnapshotAgeDays,
    });

    return { status: work.status, scope, policy, traceContext: work.traceContext };
  }

  async function executionState(key: ResearchAgentRunKey) {
    const state = await repository((repo) => repo.loadExecutionState(key));
    if (!state) {
      throw new WorkspaceError("not_found", "Research run is unavailable.");
    }

    return { ...state, policy: researchRunPolicySchema.parse(state.policy) };
  }

  async function assertActive(key: ResearchAgentRunKey) {
    if (
      env.RESEARCH_ENABLED !== "true" ||
      env.RESEARCH_AGENT_ENABLED !== "true" ||
      !(await repository((repo) => repo.assertRunnable(key)))
    ) {
      throw new WorkspaceError("conflict", "Research execution is no longer active.");
    }
  }

  return {
    execution,
    executionState,
    async beginRun(key) {
      if (env.RESEARCH_ENABLED !== "true" || env.RESEARCH_AGENT_ENABLED !== "true") {
        return false;
      }

      return repository((repo) => repo.claim(key));
    },
    async isCancelled(key) {
      return !(await repository((repo) => repo.assertRunnable(key)));
    },
    async executeTool(name, input, context) {
      await assertActive(context);

      if (name === "memory_recall") {
        const request = researchMemoryRecallInputSchema.parse(input);

        const memories = await withResearchRunDatabase(env, (db) =>
          createResearchMemoryOperations(db).recall({
            workspaceId: context.workspaceId,
            runId: context.runId,
            ...request,
          }),
        );

        return { ok: true, memories };
      }

      const current = await execution(context, "operation");
      const handlers = await createResearchAgentEvidenceTools(
        env,
        current.scope,
        context.operationId,
      );

      return handlers[name](input);
    },
    async publishReport(scope, input, operationId) {
      const replay = await withResearchRunDatabase(env, (db) =>
        replayResearchAgentPublication(db, { ...scope, operationId }, input),
      );
      if (replay) {
        return replay;
      }
      const current = await execution(scope, "operation");

      // Lost publication acknowledgements are reconciled by the adapter's exact
      // operation receipt, including after the run became terminal.
      const handlers = await createResearchAgentEvidenceTools(env, current.scope, operationId);

      const citationFormat =
        current.policy.investigatorPromptVersion === "fact-check-v2" ? "references" : "offsets";
      const result = await handlers.publish_report(input, citationFormat);

      if (!result.ok) {
        reportDiagnostic({
          operation: "research.workflow.publish",
          outcome: "deferred",
          scope: {
            workspaceId: scope.workspaceId,
            runId: scope.runId,
            operationId,
          },
          details: {
            stage: "publication",
            reason: result.rejectionReason ?? "publication-rejected",
          },
        });
        return {
          published: false,
          reason: "invalid-citations",
          feedback: result.message.slice(0, MAX_PUBLICATION_FEEDBACK_CHARACTERS),
        };
      }

      return { published: true, receiptId: operationId };
    },
    async failRun(scope, message) {
      await repository((repo) => repo.finish(scope, { status: "failed", error: message }));
    },
    async admitModelRequest(scope) {
      await assertActive(scope);
      const current = await executionState(scope);
      // The accepted run owns its immutable policy. Never authorize inference
      // from a caller's copy or compare entire serialized policy objects.
      const policy = current.policy;

      if (
        !Number.isSafeInteger(scope.inputTokenBound) ||
        scope.inputTokenBound <= 0 ||
        scope.inputTokenBound > policy.maxInputTokens ||
        scope.inputTokenBound + policy.maxOutputTokens > policy.contextWindowTokens
      ) {
        throw new WorkspaceError("conflict", "Research model context exceeds its pinned limit.");
      }

      await withResearchRunDatabase(env, async (db) => {
        const operations = createResearchAgentOperationsRepository(db);

        const key = { ...scope, operationId: scope.requestId };

        await operations.prepare(key, {
          kind: "model",
          payload: { model: policy.model, inputTokenBound: scope.inputTokenBound },
        });
        const claim = await operations.claim(key);

        if (claim.status !== "claimed") {
          throw new WorkspaceError("conflict", "Research model operation cannot be resubmitted.");
        }

        await createUsageRepository(db).claimInference({
          workspaceId: scope.workspaceId,
          requestId: scope.requestId,
          model: policy.model,
          inputTokenBound: scope.inputTokenBound,
          maxOutputTokens: policy.maxOutputTokens,
        });
      });
    },
  };
}
