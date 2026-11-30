import {
  type ConversationSummaryPolicyEnvironment,
  requireConversationSummaryPolicy,
} from "../../config/conversation-summary";
import { createConversationSummaryRepository } from "../../db/conversation-summaries";
import { createUsageRepository } from "../../db/usage";
import { createAgentTelemetry } from "../../telemetry/agent";
import { withTraceContext } from "../../telemetry/context";
import { executionTrace } from "../../telemetry/execution";
import { withJobDatabase } from "../jobs";
import { createConversationSummaryModel } from "./model";
import type { ConversationSummaryRuntime } from "./ports";

export type ConversationSummaryEnvironment = ConversationSummaryPolicyEnvironment &
  Pick<Cloudflare.Env, "AI" | "HYPERDRIVE" | "CONVERSATION_SUMMARY_WORKFLOW">;

export function createConversationSummaryRuntime(
  env: ConversationSummaryEnvironment,
): ConversationSummaryRuntime {
  const repository = <T>(
    work: (repo: ReturnType<typeof createConversationSummaryRepository>) => Promise<T>,
  ) => withJobDatabase(env, (db) => work(createConversationSummaryRepository(db)));

  const requireEnabled: ConversationSummaryRuntime["requireEnabled"] = (policy) =>
    requireConversationSummaryPolicy(env, policy);

  return {
    load: (key) => repository((repo) => repo.load(key)),
    begin: (key) => repository((repo) => repo.begin(key)),
    publish: (key, text) => repository((repo) => repo.publish(key, text)),
    fail: (key, error) => repository((repo) => repo.fail(key, error)),
    requireEnabled,
    generate: (execution) =>
      withTraceContext(execution.traceContext, () =>
        executionTrace(env, execution, "conversation_summary.generate", async () => {
          const telemetry = createAgentTelemetry(env, {
            workspaceId: execution.workspaceId,
            threadId: execution.threadId,
            jobId: execution.jobId,
            agentName: "ConversationSummary",
            ...(execution.traceContext ? { traceContext: execution.traceContext } : {}),
          });

          try {
            return await createConversationSummaryModel(
              env.AI,
              requireEnabled,
              telemetry?.options,
            )(execution);
          } finally {
            await telemetry?.flush();
          }
        }),
      ),
    async reserve(execution, inputTokenBound) {
      requireEnabled(execution.policy);
      await withJobDatabase(env, async (db) => {
        const ledger = createUsageRepository(db);

        requireEnabled(execution.policy);
        await ledger.claimInference({
          workspaceId: execution.workspaceId,
          requestId: execution.jobId,
          model: execution.policy.model,
          inputTokenBound,
          maxOutputTokens: execution.policy.maxOutputTokens,
        });
      });
    },
    async settle(key, usage) {
      await withJobDatabase(env, (db) =>
        createUsageRepository(db)
          .recordInference({
            workspaceId: key.workspaceId,
            requestId: key.jobId,
            ...usage,
          })
          .then(() => undefined),
      );
    },
  };
}
