import { WorkspaceError } from "../contracts/workspace";
import { createAssistantRepository } from "../db/assistant";
import { type ClaimInference, createUsageRepository, type RecordInference } from "../db/usage";
import { reportDiagnostic } from "../telemetry/diagnostics";
import { executionTrace, tracedOperations } from "../telemetry/execution";
import { AssistantAgent as AssistantRuntime, assistantAgentName } from "./assistant";
import {
  assistantUsageBatchSize,
  assistantUsageClaimPrefix,
  assistantUsageCursorKey,
  assistantUsagePrefix,
  assistantUsageRetrySeconds,
  type NativeAssistantModelRequest,
} from "./assistant/usage";
import { createAssistantServices } from "./assistant-services";
import { observeScopedInferenceUsage, requestInferenceStreamUsage } from "./inference";
import { withJobDatabase } from "./jobs";

/** Cloudflare composition root. The runtime only depends on application ports. */
export class AssistantAgent extends AssistantRuntime {
  #usageReconciliation: Promise<void> | undefined;

  protected override async admitNativeModelRequest(
    input: NativeAssistantModelRequest,
  ): Promise<void> {
    const key = `${assistantUsageClaimPrefix}${input.requestId}`;
    if (await this.ctx.storage.get(key)) {
      throw new WorkspaceError("conflict", "Assistant model request was already admitted.");
    }

    const claim: ClaimInference = {
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      model: input.policy.model,
      inputTokenBound: input.inputTokenBound,
      maxOutputTokens: input.policy.maxOutputTokens,
    };
    // The caller has durably fenced requestedSteps. This queue is accounting
    // evidence, not a replay permit, even after successful export removes it.
    await this.ctx.storage.put(key, claim);
    await this.schedule(assistantUsageRetrySeconds, "reconcileInferenceUsage");
  }

  protected override createServices() {
    const services = createAssistantServices(this.env);
    const scope = this.state.scope;
    const turnId = this.state.active?.turnId;

    return scope && turnId
      ? tracedOperations(
          this.env,
          { workspaceId: scope.workspaceId, turnId },
          "assistant.persistence",
          services,
        )
      : services;
  }

  override getAIBinding(): Ai {
    return observeScopedInferenceUsage(
      requestInferenceStreamUsage(super.getAIBinding()),
      () => this.currentAssistantModelRequest(),
      async (scope, usage) => {
        const receipt: RecordInference = {
          workspaceId: scope.workspaceId,
          requestId: scope.requestId,
          ...usage,
        };

        // Never discard complete provider evidence just because SQL is unavailable.
        const key = `${assistantUsagePrefix}${scope.requestId}`;
        const existing = await this.ctx.storage.get<RecordInference>(key);
        if (
          existing &&
          (existing.workspaceId !== receipt.workspaceId ||
            existing.inputTokens !== receipt.inputTokens ||
            existing.outputTokens !== receipt.outputTokens)
        ) {
          throw new WorkspaceError("conflict", "Assistant usage conflicts with its local receipt.");
        }

        await executionTrace(
          this.env,
          scope,
          "assistant.model.usage",
          async () => {
            await this.ctx.storage.put(key, receipt);
            await this.schedule(assistantUsageRetrySeconds, "reconcileInferenceUsage");
          },
          { ...usage, model: scope.policy.model },
        );
      },
    );
  }

  async reconcileInferenceUsage(): Promise<void> {
    if (this.#usageReconciliation) {
      return this.#usageReconciliation;
    }

    this.#usageReconciliation = this.#drainInferenceUsage();
    try {
      await this.#usageReconciliation;
    } finally {
      this.#usageReconciliation = undefined;
    }
  }

  async #drainInferenceUsage(): Promise<void> {
    const cursor = await this.ctx.storage.get<string>(assistantUsageCursorKey);
    let pending = await this.ctx.storage.list<ClaimInference | RecordInference>({
      prefix: assistantUsagePrefix,
      ...(cursor ? { startAfter: cursor } : {}),
      limit: assistantUsageBatchSize,
    });
    if (pending.size === 0 && cursor) {
      pending = await this.ctx.storage.list<ClaimInference | RecordInference>({
        prefix: assistantUsagePrefix,
        limit: assistantUsageBatchSize,
      });
    }

    for (const [key, receipt] of pending) {
      // Rotate attempted keys, including failures, so an unavailable/conflicting
      // first batch cannot starve later receipts across alarms or eviction.
      await this.ctx.storage.put(assistantUsageCursorKey, key);
      try {
        const claimKey = `${assistantUsageClaimPrefix}${receipt.requestId}`;
        const usageKey = `${assistantUsagePrefix}${receipt.requestId}`;
        const claim = await this.ctx.storage.get<ClaimInference>(claimKey);
        const usage = await this.ctx.storage.get<RecordInference>(usageKey);
        if (!claim && !usage) {
          continue;
        }

        await executionTrace(this.env, receipt, "assistant.inference-usage.record", () =>
          withJobDatabase(this.env, (db) => {
            const repository = createUsageRepository(db);

            return claim
              ? repository.exportInference({ claim, usage })
              : repository.recordInference(usage!);
          }),
        );
        // If totals arrive during an unknown-claim export, leave that new receipt
        // queued. SQL now owns the claim and can accept its late settlement.
        await this.ctx.storage.delete([...(claim ? [claimKey] : []), ...(usage ? [usageKey] : [])]);
      } catch (error) {
        reportDiagnostic({
          operation: "assistant.inference_usage.settlement",
          outcome: "deferred",
          error,
          scope: { workspaceId: receipt.workspaceId, requestId: receipt.requestId },
          details: { stage: "record_usage" },
        });
      }
    }

    const remaining = await this.ctx.storage.list({ prefix: assistantUsagePrefix, limit: 1 });
    if (remaining.size) {
      await this.schedule(assistantUsageRetrySeconds, "reconcileInferenceUsage");
    } else {
      await this.ctx.storage.delete(assistantUsageCursorKey);
    }
  }
}

export async function dispatchAssistantOutbox(
  env: Pick<Cloudflare.Env, "HYPERDRIVE" | "ASSISTANT_AGENT" | "ASSISTANT_ENABLED">,
) {
  const pending = await withJobDatabase(env, (db) =>
    createAssistantRepository(db).pendingTurns(20),
  );

  for (const item of pending) {
    try {
      const execution = await withJobDatabase(env, (db) =>
        createAssistantRepository(db).execution(item.workspaceId, item.turnId),
      );

      if (!execution) {
        continue;
      }

      const agent = env.ASSISTANT_AGENT.get(
        env.ASSISTANT_AGENT.idFromName(
          assistantAgentName({ workspaceId: item.workspaceId, threadId: execution.thread.id }),
        ),
      );

      if (item.status === "cancelled") {
        await agent.cancelTurn({ workspaceId: item.workspaceId, turnId: item.turnId });
        await withJobDatabase(env, (db) =>
          createAssistantRepository(db).acknowledgeCancellation(item.workspaceId, item.turnId),
        );
      } else if (env.ASSISTANT_ENABLED === "true") {
        await agent.startTurn({ workspaceId: item.workspaceId, turnId: item.turnId });
      } else {
        // Export/cleanup remains recoverable even while new inference is disabled.
        await agent.retryExport({ workspaceId: item.workspaceId, turnId: item.turnId });
      }
    } catch (error) {
      reportDiagnostic({
        operation: "assistant.outbox.dispatch",
        outcome: "deferred",
        error,
        scope: { workspaceId: item.workspaceId, turnId: item.turnId },
      });
    }
  }
}
