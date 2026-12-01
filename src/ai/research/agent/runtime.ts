import type { ResearchAgentRunKey } from "../../../contracts/research/execution";
import { createResearchAgentOperationsRepository } from "../../../db/research/agent-operations";
import { createUsageRepository } from "../../../db/usage";
import { withResearchRunDatabase } from "../../../server/research/environment";
import { createOperations } from "../../../server/research/worker";
import { withTraceContext } from "../../../telemetry/context";
import { reportDiagnostic } from "../../../telemetry/diagnostics";
import { executionTrace } from "../../../telemetry/execution";
import { observeScopedInferenceUsage, requestInferenceStreamUsage } from "../../inference";
import { ResearchWorkflowAgent as NativeAgent } from "./agent";

type PendingUsage = {
  workspaceId: string;
  runId: string;
  requestId: string;
  inputTokens: number;
  outputTokens: number;
};

const usagePrefix = "research-workflow-usage:";

const cancellationFenceKey = "research-workflow-cancelled";

const pendingStartKey = "research-workflow-pending-start";

/** Worker binding composition: capture raw usage before settlement can fail. */
export class ResearchWorkflowAgent extends NativeAgent {
  #starting: Promise<string> | null = null;

  async startResearch(key: ResearchAgentRunKey): Promise<string> {
    if (this.#starting) {
      return this.#starting;
    }

    const starting = this.#startResearch(key);

    this.#starting = starting;

    try {
      return await starting;
    } finally {
      this.#starting = null;
    }
  }

  async #startResearch(key: ResearchAgentRunKey): Promise<string> {
    if (await this.ctx.storage.get<boolean>(cancellationFenceKey)) {
      return key.runId;
    }

    const execution = await createOperations(this.env).executionState(key);

    if (execution.policy.executionVersion !== "research-workflow-v3") {
      throw new Error("Research execution belongs to another runtime.");
    }

    if (execution.status !== "queued" && execution.status !== "running") {
      return key.runId;
    }

    // runWorkflow records the stable ID after create succeeds. Repeated dispatch
    // can then inspect the same instance without issuing another create.
    if (this.getWorkflow(key.runId)) {
      return key.runId;
    }

    if (await this.ctx.storage.get<boolean>(cancellationFenceKey)) {
      return key.runId;
    }

    // Retain uncertainty across eviction/lost create acknowledgements. Cancellation
    // cannot acknowledge an absent instance while this intent is unresolved.
    await this.ctx.storage.put(pendingStartKey, key);

    const workflowId = await withTraceContext(execution.traceContext, () =>
      executionTrace(this.env, key, "research.workflow.start", () =>
        this.runWorkflow(
          "RESEARCH_INVESTIGATION_WORKFLOW",
          { ...key, traceContext: execution.traceContext },
          {
            id: key.runId,
            agentBinding: "RESEARCH_WORKFLOW_AGENT",
          },
        ),
      ),
    );

    // Cancellation can interleave with the remote create, even after its active
    // Postgres read. Never leave that late-created Workflow running.
    if (await this.ctx.storage.get<boolean>(cancellationFenceKey)) {
      await this.#terminateStartedWorkflow(key.runId);
    }

    await this.ctx.storage.delete(pendingStartKey);

    return workflowId;
  }

  async #terminateStartedWorkflow(runId: string): Promise<void> {
    const instance = await this.env.RESEARCH_INVESTIGATION_WORKFLOW.get(runId);

    const status = await instance.status();

    if (!["complete", "errored", "terminated"].includes(status.status)) {
      await instance.terminate();
    }
  }

  async cancelResearch(): Promise<void> {
    // Write before the first external await. Later starts, including after DO
    // eviction, cannot cross this fence.
    await this.ctx.storage.put(cancellationFenceKey, true);

    if (this.#starting) {
      // A rejected create is reconciled from its durable intent below; absence
      // is not proof that an uncertain remote create cannot complete later.
      await Promise.allSettled([this.#starting]);
    }

    const pending = await this.ctx.storage.get<ResearchAgentRunKey>(pendingStartKey);

    if (pending) {
      await this.#terminateStartedWorkflow(pending.runId);
      await this.ctx.storage.delete(pendingStartKey);
    }

    const submissions = await this.listSubmissions({ limit: 20 });

    await Promise.all(
      submissions.map((submission) => this.cancelSubmission(submission.submissionId)),
    );
  }

  protected override observeResearchAIBinding(binding: Ai): Ai {
    return observeScopedInferenceUsage(
      requestInferenceStreamUsage(binding),
      () => this.currentResearchModelRequest(),
      async (scope, usage) => {
        const receipt: PendingUsage = {
          workspaceId: scope.workspaceId,
          runId: scope.runId,
          requestId: scope.requestId,
          ...usage,
        };

        await this.ctx.storage.put(`${usagePrefix}${receipt.requestId}`, receipt);
        await this.schedule(60, "reconcileInferenceUsage");
        await executionTrace(
          this.env,
          { workspaceId: scope.workspaceId, runId: scope.runId },
          "research.workflow.model.usage",
          () => this.reconcileInferenceUsage(),
          { ...usage, model: scope.policy.model, actorType: "agent" },
        );
      },
    );
  }

  async reconcileInferenceUsage(): Promise<void> {
    const pending = await this.ctx.storage.list<PendingUsage>({ prefix: usagePrefix, limit: 20 });

    let deferred = false;

    for (const [storageKey, receipt] of pending) {
      try {
        await withResearchRunDatabase(this.env, async (db) => {
          const operations = createResearchAgentOperationsRepository(db);

          const key = {
            workspaceId: receipt.workspaceId,
            runId: receipt.runId,
            operationId: receipt.requestId,
          };

          await operations.complete(key, {
            result: { usageObserved: true },
            usage: { inputTokens: receipt.inputTokens, outputTokens: receipt.outputTokens },
          });
          await createUsageRepository(db).recordInference(receipt);
          await operations.markUsageSettled(key);
        });
        await this.ctx.storage.delete(storageKey);
      } catch (error) {
        reportDiagnostic({
          operation: "research.workflow.usage_reconcile",
          outcome: "deferred",
          error,
          scope: {
            workspaceId: receipt.workspaceId,
            runId: receipt.runId,
            requestId: receipt.requestId,
          },
          details: { stage: "persist_usage_receipt" },
        });
        deferred = true;
      }
    }

    if (deferred || pending.size === 20) {
      await this.schedule(60, "reconcileInferenceUsage");
    }
  }
}
