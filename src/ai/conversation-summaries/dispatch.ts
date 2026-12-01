import { readConversationSummaryPolicy } from "../../config/conversation-summary";
import { createConversationSummaryRepository } from "../../db/conversation-summaries";
import { withTraceContext } from "../../telemetry/context";
import { reportDiagnostic } from "../../telemetry/diagnostics";
import { executionTrace } from "../../telemetry/execution";
import { withJobDatabase } from "../jobs";
import { reconcileConversationSummaryCheckpoint } from "./execution";
import { conversationSummaryWorkflowId, type ConversationSummaryWorkflowParams } from "./identity";
import type { ConversationSummaryRuntime } from "./ports";
import { type ConversationSummaryEnvironment, createConversationSummaryRuntime } from "./runtime";

type DispatchRuntime = Pick<ConversationSummaryRuntime, "settle" | "publish" | "fail">;

/** Create/get always use the same ID. Recovery-only rows may inspect an existing
 * instance but never create one. Missing recovery evidence defers with its hold. */
export async function dispatchConversationSummary(
  binding: Pick<Workflow<ConversationSummaryWorkflowParams>, "create" | "get">,
  key: ConversationSummaryWorkflowParams,
  runtime: DispatchRuntime,
  recoveryOnly = false,
): Promise<void> {
  // Pending-scan metadata is not part of either native Workflow parameters or
  // the repository execution identity.
  const params: ConversationSummaryWorkflowParams = {
    workspaceId: key.workspaceId,
    threadId: key.threadId,
    jobId: key.jobId,
    ...(key.traceContext ? { traceContext: key.traceContext } : {}),
  };

  const id = conversationSummaryWorkflowId(params);

  if (!recoveryOnly) {
    try {
      await binding.create({ id, params });
    } catch (error) {
      // Get/status below distinguishes a duplicate from unavailable infrastructure.
      reportDiagnostic({
        operation: "conversation_summary.dispatch",
        outcome: "deferred",
        error,
        scope: { workspaceId: params.workspaceId, jobId: params.jobId },
        details: { stage: "create_reconcile" },
      });
    }
  }

  const instance = await binding.get(id);

  const status = await instance.status();

  if (status.status === "complete") {
    await reconcileConversationSummaryCheckpoint(
      { workspaceId: key.workspaceId, threadId: key.threadId, jobId: key.jobId },
      status.output,
      runtime,
    );
  } else if (status.status === "errored" || status.status === "terminated") {
    await runtime.fail(
      { workspaceId: key.workspaceId, threadId: key.threadId, jobId: key.jobId },
      "Conversation summary runtime stopped. No paid request was restarted.",
    );
  }
}

export async function reconcileConversationSummaries(env: ConversationSummaryEnvironment) {
  const policy = readConversationSummaryPolicy(env);

  // Enqueue errors must not prevent recovery of already accepted work.
  let enqueueDeferred = false;

  if (policy) {
    try {
      await withJobDatabase(env, (db) =>
        createConversationSummaryRepository(db).enqueueIdle(policy, 10),
      );
    } catch (error) {
      enqueueDeferred = true;
      reportDiagnostic({
        operation: "conversation_summary.admission",
        outcome: "deferred",
        error,
        details: { stage: "enqueue" },
      });
    }
  } else {
    reportDiagnostic({
      operation: "conversation_summary.admission",
      outcome: "skipped",
      details: { stage: "admission", reason: "disabled_or_missing_policy" },
    });
  }

  const pending = await withJobDatabase(env, (db) =>
    createConversationSummaryRepository(db).pending(20),
  );

  const runtime = createConversationSummaryRuntime(env);

  const results = await Promise.allSettled(
    pending.map((key) =>
      withTraceContext(key.traceContext, () =>
        executionTrace(env, key, "conversation_summary.dispatch", () =>
          dispatchConversationSummary(
            env.CONVERSATION_SUMMARY_WORKFLOW,
            key,
            runtime,
            key.recoveryOnly ?? false,
          ),
        ),
      ),
    ),
  );

  results.forEach((result, index) => {
    if (result.status === "rejected") {
      const key = pending[index];

      if (!key) {
        return;
      }

      reportDiagnostic({
        operation: "conversation_summary.reconciliation",
        outcome: "deferred",
        error: result.reason,
        scope: { workspaceId: key.workspaceId, jobId: key.jobId },
        details: { stage: "workflow_reconcile" },
      });
    }
  });

  return {
    attempted: pending.length,
    deferred: results.filter((result) => result.status === "rejected").length,
    enqueueDeferred,
  };
}
