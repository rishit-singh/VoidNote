import { researchRunPolicySchema } from "../../../config/research-runs";
import type { ResearchRunExecutionKey } from "../../../contracts/research/runs";
import { createResearchRunsRepository } from "../../../db/research/runs";
import { createUsageRepository } from "../../../db/usage";
import { reportDiagnostic } from "../../../telemetry/diagnostics";
import { researchAgentName } from "../agent-identity";
import { settleResearchAgentOperations } from "../agent-settlement";
import {
  type ResearchRunEnvironment,
  withResearchRunDatabase as withJobDatabase,
} from "./environment";

type Binding = NonNullable<ResearchRunEnvironment["RESEARCH_RUN_WORKFLOW"]>;

function investigationFailure(status: {
  status: string;
  error?: { name: string; message: string };
}) {
  if (status.status === "terminated") {
    return {
      reason: "workflow_terminated",
      message: "Research investigation was terminated before publication.",
    };
  }

  // Match only application-owned text. Workflow/provider messages can contain
  // private prompt material; never publish them or append them to diagnostics.
  if (
    status.error?.message === "Research model context exceeds its pinned limit." ||
    status.error?.message === "ThinkPromptError: Research model context exceeds its pinned limit."
  ) {
    return {
      reason: "context_limit",
      message:
        "Research exceeded its pinned model context limit before publication. Start a new, narrower investigation with fewer questions or sources.",
    };
  }

  return {
    reason: "workflow_failed",
    message: "Research investigation failed before publication.",
  };
}

async function terminateWorkflowIfPresent(binding: Binding, runId: string) {
  try {
    const instance = await binding.get(runId);

    const status = await instance.status();

    if (!["complete", "errored", "terminated"].includes(status.status)) {
      await instance.terminate();
    }
  } catch (error) {
    // Bindings can defer instance lookup until status/termination.
    if (error instanceof Error && error.message === "instance.not_found") {
      return;
    }

    throw error;
  }
}

/** Create/get always share the run's stable command identity. */
export async function dispatchResearchRun(
  env: ResearchRunEnvironment,
  key: ResearchRunExecutionKey,
  cancel = false,
) {
  const work = await withJobDatabase(env, (db) => createResearchRunsRepository(db).loadWork(key));

  if (!work) {
    return;
  }

  if (researchRunPolicySchema.parse(work.policy).executionVersion === "research-workflow-v3") {
    const binding = env.RESEARCH_INVESTIGATION_WORKFLOW;

    if (!binding) {
      throw new Error("Research investigation Workflow binding is unavailable.");
    }

    const enabled = env.RESEARCH_ENABLED === "true" && env.RESEARCH_AGENT_ENABLED === "true";

    if (cancel || work.status === "cancelled") {
      if (!env.RESEARCH_WORKFLOW_AGENT) {
        throw new Error("Research investigation Agent binding is unavailable.");
      }

      const { getAgentByName } = await import("agents");

      const agent = await getAgentByName(env.RESEARCH_WORKFLOW_AGENT, researchAgentName(key));

      await agent.cancelResearch();
      await terminateWorkflowIfPresent(binding, key.runId);
      await withJobDatabase(env, (db) =>
        createResearchRunsRepository(db).acknowledgeCancellation(key),
      );

      return;
    }

    const status = await (async () => {
      try {
        const instance = await binding.get(key.runId);

        return await instance.status();
      } catch (error) {
        if (
          enabled &&
          work.status === "queued" &&
          error instanceof Error &&
          error.message === "instance.not_found"
        ) {
          if (!env.RESEARCH_WORKFLOW_AGENT) {
            throw new Error("Research investigation Agent binding is unavailable.");
          }

          const { getAgentByName } = await import("agents");

          const agent = await getAgentByName(env.RESEARCH_WORKFLOW_AGENT, researchAgentName(key));

          try {
            await agent.startResearch(key);
          } catch (startError) {
            // Inspect the same ID after a lost create acknowledgement.
            reportDiagnostic({
              operation: "research_run.dispatch",
              outcome: "deferred",
              error: startError,
              scope: { workspaceId: key.workspaceId, runId: key.runId },
              details: { stage: "start_reconcile" },
            });
          }

          const instance = await binding.get(key.runId);

          return await instance.status();
        }

        // Queued work may never have started before admission was disabled.
        // Missing running instances and unexpected lookup errors require recovery.
        if (
          !enabled &&
          work.status === "queued" &&
          error instanceof Error &&
          error.message === "instance.not_found"
        ) {
          reportDiagnostic({
            operation: "research_run.dispatch",
            outcome: "skipped",
            scope: { workspaceId: key.workspaceId, runId: key.runId },
            details: { stage: "workflow_reconcile", reason: "not_started_disabled" },
          });

          return null;
        }

        throw error;
      }
    })();

    if (!status) {
      return;
    }

    if (["errored", "terminated"].includes(status.status)) {
      const failure = investigationFailure(status);

      await withJobDatabase(env, (db) =>
        createResearchRunsRepository(db).finish(key, {
          status: "failed",
          error: failure.message,
        }),
      );
      reportDiagnostic({
        operation: "research_run.dispatch",
        outcome: "failed",
        scope: { workspaceId: key.workspaceId, runId: key.runId },
        details: { stage: "workflow_terminal", reason: failure.reason },
      });
    } else if (status.status === "complete") {
      const run = await withJobDatabase(env, (db) =>
        createResearchRunsRepository(db).loadWork(key),
      );

      if (run?.status === "running") {
        await withJobDatabase(env, (db) =>
          createResearchRunsRepository(db).finish(key, {
            status: "failed",
            error: "Research investigation completed without a durably published report.",
          }),
        );
      }
    }

    return;
  }

  if (researchRunPolicySchema.parse(work.policy).executionVersion === "research-agent-v2") {
    if (!env.RESEARCH_AGENT) {
      throw new Error("Research Agent binding is unavailable.");
    }

    const agent = env.RESEARCH_AGENT.get(env.RESEARCH_AGENT.idFromName(researchAgentName(key)));

    if (cancel || work.status === "cancelled") {
      await agent.cancelResearchRun(key);
      await withJobDatabase(env, (db) =>
        createResearchRunsRepository(db).acknowledgeCancellation(key),
      );
    } else if (env.RESEARCH_AGENT_ENABLED === "true") {
      await agent.startResearchRun(key);
    } else {
      reportDiagnostic({
        operation: "research_run.dispatch",
        outcome: "skipped",
        scope: { workspaceId: key.workspaceId, runId: key.runId },
        details: { stage: "admission", reason: "disabled" },
      });
      await agent.reconcileResearchPublication();
    }

    return;
  }

  const binding = env.RESEARCH_RUN_WORKFLOW;

  if (!binding) {
    throw new Error("Research Workflow binding is unavailable.");
  }

  const params = { workspaceId: key.workspaceId, runId: key.runId };

  if (cancel || work.status === "cancelled") {
    await terminateWorkflowIfPresent(binding, key.runId);
    await withJobDatabase(env, (db) =>
      createResearchRunsRepository(db).acknowledgeCancellation(key),
    );

    return;
  }

  try {
    await binding.create({ id: key.runId, params });
  } catch (error) {
    // The create acknowledgement can be lost. Existing instance status below is
    // authoritative; never invent another Workflow ID or operation identity.
    reportDiagnostic({
      operation: "research_run.dispatch",
      outcome: "deferred",
      error,
      scope: { workspaceId: key.workspaceId, runId: key.runId },
      details: { stage: "create_reconcile" },
    });
  }

  const instance = await binding.get(key.runId);

  const status = await instance.status();

  if (status.status === "errored" || status.status === "terminated") {
    await withJobDatabase(env, async (db) => {
      await createResearchRunsRepository(db).finish(key, {
        status: "failed",
        error: "Research Workflow stopped. Uncertain paid operations were not replayed.",
      });
    });
  } else if (status.status === "complete") {
    const run = await withJobDatabase(env, (db) => createResearchRunsRepository(db).loadWork(key));

    if (run?.status === "running") {
      await withJobDatabase(env, (db) =>
        createResearchRunsRepository(db).finish(key, {
          status: "failed",
          error: "Workflow completed without a durably published report.",
        }),
      );
    }
  }
}

export async function reconcileResearchRuns(env: ResearchRunEnvironment, limit = 20) {
  const agentSettlement = await settleResearchAgentOperations(env);

  const pending = await withJobDatabase(env, (db) =>
    createResearchRunsRepository(db).pendingDispatch(limit),
  );

  const settled = await withJobDatabase(env, (db) =>
    createResearchRunsRepository(db).pendingDiscoverySettlement(10),
  );

  const inferenceSettlements = await withJobDatabase(env, (db) =>
    createResearchRunsRepository(db).pendingInferenceSettlement(10),
  );

  const [dispatchResults, settlementResults, inferenceSettlementResults] = await Promise.all([
    Promise.allSettled(pending.map((key) => dispatchResearchRun(env, key))),
    Promise.allSettled(
      settled.map((operation) =>
        withJobDatabase(env, (db) =>
          createUsageRepository(db).recordService({
            workspaceId: operation.workspaceId,
            provider: "firecrawl",
            operationId: operation.operationId,
            actualUnits: operation.creditsUsed!,
          }),
        ),
      ),
    ),
    Promise.allSettled(
      inferenceSettlements.map((operation) =>
        withJobDatabase(env, async (db) => {
          if (!operation.usage) {
            return;
          }

          await createUsageRepository(db).recordInference({
            workspaceId: operation.workspaceId,
            requestId: operation.operationId,
            ...operation.usage,
          });
          await createResearchRunsRepository(db).settleQuestionInference(
            { workspaceId: operation.workspaceId, runId: operation.runId },
            operation.questionId,
          );
        }),
      ),
    ),
  ]);

  dispatchResults.forEach((result, index) => {
    if (result.status === "rejected") {
      const key = pending[index];

      if (!key) {
        return;
      }

      reportDiagnostic({
        operation: "research_run.reconciliation",
        outcome: "deferred",
        error: result.reason,
        scope: { workspaceId: key.workspaceId, runId: key.runId },
        details: { stage: "workflow_reconcile" },
      });
    }
  });
  settlementResults.forEach((result, index) => {
    if (result.status === "rejected") {
      const operation = settled[index];

      if (!operation) {
        return;
      }

      reportDiagnostic({
        operation: "research_run.discovery_settlement",
        outcome: "deferred",
        error: result.reason,
        scope: { workspaceId: operation.workspaceId, operationId: operation.operationId },
        details: { stage: "persist_usage" },
      });
    }
  });
  inferenceSettlementResults.forEach((result, index) => {
    if (result.status === "rejected") {
      const operation = inferenceSettlements[index];

      if (!operation) {
        return;
      }

      reportDiagnostic({
        operation: "research_run.inference_settlement",
        outcome: "deferred",
        error: result.reason,
        scope: { workspaceId: operation.workspaceId, runId: operation.runId },
        details: { stage: "persist_usage" },
      });
    }
  });

  return {
    agentSettlement,
    attempted: pending.length,
    deferred: dispatchResults.filter((result) => result.status === "rejected").length,
    settlementAttempted: settled.length,
    settlementDeferred: settlementResults.filter((result) => result.status === "rejected").length,
    inferenceSettlementAttempted: inferenceSettlements.length,
    inferenceSettlementDeferred: inferenceSettlementResults.filter(
      (result) => result.status === "rejected",
    ).length,
  };
}

export type ResearchRunWorkflowBinding = Pick<Binding, "create" | "get">;
