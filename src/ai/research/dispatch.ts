import { createResearchRepository } from "../../db/research";
import { createUsageRepository } from "../../db/usage";
import { reportDiagnostic } from "../../telemetry/diagnostics";
import { withJobDatabase } from "../jobs";
import { researchWorkflowId } from "./identity";
import type { ResearchExecutionKey } from "./ports";
import type { ResearchEnvironment } from "./runtime";

type ResearchDispatchEnvironment = Pick<ResearchEnvironment, "HYPERDRIVE" | "RESEARCH_WORKFLOW">;

export async function dispatchResearchItem(
  env: ResearchDispatchEnvironment,
  key: ResearchExecutionKey,
  cancel = false,
) {
  const id = researchWorkflowId(key);

  if (cancel) {
    // An absent instance is made terminal too, fencing delayed original dispatch.
    // create is idempotent by Workflow ID; a failed create is reconciled by get.
    try {
      await env.RESEARCH_WORKFLOW.create({ id, params: key });
    } catch (error) {
      /* inspect existing below */
      reportDiagnostic({
        operation: "research.dispatch",
        outcome: "deferred",
        error,
        scope: { workspaceId: key.workspaceId, operationId: key.batchId },
        details: { stage: "cancel_create_reconcile" },
      });
    }

    const instance = await env.RESEARCH_WORKFLOW.get(id);

    const status = await instance.status();

    if (!["complete", "errored", "terminated"].includes(status.status)) {
      await instance.terminate();
    }

    await withJobDatabase(env, (db) => createResearchRepository(db).acknowledgeCleanup(key));

    return;
  }

  try {
    await env.RESEARCH_WORKFLOW.create({ id, params: key });
  } catch (error) {
    // A lost create acknowledgement is not an instruction to invent a new ID.
    reportDiagnostic({
      operation: "research.dispatch",
      outcome: "deferred",
      error,
      scope: { workspaceId: key.workspaceId, operationId: key.batchId },
      details: { stage: "create_reconcile" },
    });
    const instance = await env.RESEARCH_WORKFLOW.get(id);

    const status = await instance.status();

    if (["errored", "terminated", "complete"].includes(status.status)) {
      await withJobDatabase(env, async (db) => {
        const repo = createResearchRepository(db);

        const execution = await repo.execution.load(key);

        if (!execution) {
          return;
        }

        const uncertain = execution.facts.some((fact) => fact.state === "started");

        await repo.execution.finish(
          key,
          uncertain ? "needs-input" : "failed",
          uncertain
            ? "The runtime stopped with an uncertain extraction. Its paid request will not be replayed."
            : "The runtime stopped before completing this item. Completed checkpoints are retained.",
        );
      });
    }
  }
}

/** Register with the existing scheduled reconciler. The scan rotates attempts
 * before I/O, including cancellations; waitUntil notification is only a hint. */
export async function reconcileResearch(env: ResearchDispatchEnvironment, limit = 20) {
  const pending = await withJobDatabase(env, (db) =>
    createResearchRepository(db).pendingDispatch(limit),
  );

  const results = await Promise.allSettled(
    pending.map((item) => {
      // Scan metadata is not part of the strict, persisted Workflow input.
      const key: ResearchExecutionKey = {
        workspaceId: item.workspaceId,
        batchId: item.batchId,
        personId: item.personId,
        generation: item.generation,
      };

      return dispatchResearchItem(env, key, item.status === "cancelled");
    }),
  );

  results.forEach((result, index) => {
    if (result.status === "rejected") {
      const key = pending[index];

      if (!key) {
        return;
      }

      reportDiagnostic({
        operation: "research.reconciliation",
        outcome: "deferred",
        error: result.reason,
        scope: { workspaceId: key.workspaceId, operationId: key.batchId },
        details: { stage: "workflow_reconcile" },
      });
    }
  });

  const { inference: usage, discovery: discoveries } = await withJobDatabase(env, (db) =>
    createResearchRepository(db).pendingSettlement(5),
  );

  // A terminal/cancelled item can still own known usage awaiting settlement.
  // This path never invokes a model or releases an uncertain hold.
  const settlements = await Promise.allSettled(
    usage.map(async (receipt) => {
      await withJobDatabase(env, async (db) => {
        await createUsageRepository(db).recordInference({
          workspaceId: receipt.workspaceId,
          requestId: receipt.operationId,
          ...receipt.usage,
        });
        await createResearchRepository(db).execution.markSettled(receipt, receipt.factKey);
      });
    }),
  );

  const discoverySettlements = await Promise.allSettled(
    discoveries.map((receipt) =>
      withJobDatabase(env, async (db) => {
        await createUsageRepository(db).recordService({
          workspaceId: receipt.workspaceId,
          provider: "firecrawl",
          operationId: receipt.operationId,
          actualUnits: receipt.creditsUsed,
        });
        await createResearchRepository(db).execution.markDiscoverySettled(receipt);
      }),
    ),
  );

  discoverySettlements.forEach((result, index) => {
    const receipt = discoveries[index];

    if (result.status === "rejected" && receipt) {
      reportDiagnostic({
        operation: "research.discovery_settlement",
        outcome: "deferred",
        error: result.reason,
        scope: { workspaceId: receipt.workspaceId, operationId: receipt.operationId },
        details: { stage: "persist_usage" },
      });
    }
  });

  settlements.forEach((result, index) => {
    if (result.status === "rejected") {
      const receipt = usage[index];

      if (!receipt) {
        return;
      }

      reportDiagnostic({
        operation: "research.usage_settlement",
        outcome: "deferred",
        error: result.reason,
        scope: { workspaceId: receipt.workspaceId, operationId: receipt.operationId },
        details: { stage: "persist_usage" },
      });
    }
  });

  return {
    attempted: pending.length,
    deferred: results.filter((result) => result.status === "rejected").length,
    usageAttempted: usage.length,
    usageDeferred: settlements.filter((result) => result.status === "rejected").length,
    discoveryAttempted: discoveries.length,
    discoveryDeferred: discoverySettlements.filter((result) => result.status === "rejected").length,
  };
}
