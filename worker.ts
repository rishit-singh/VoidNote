import handler from "./.open-next/worker.js";
import { instrumentWorker } from "./src/telemetry/worker";
import { enrichOperation, traceOperation } from "./src/telemetry/operations";
import { reportDiagnostic } from "./src/telemetry/diagnostics";
import { dispatchRecordingOutbox } from "./recording-workflow";
import { dispatchSummaryOutbox } from "./src/ai/summary";
import { dispatchAssistantOutbox } from "./src/ai/assistant-runtime";
import { reconcileResearch } from "./src/ai/research";
import { reconcileResearchRuns } from "./src/ai/research/runs";
import { dispatchAssistantArtifacts } from "./src/ai/assistant-artifacts";
import { assistantOutputResponse } from "./src/ai/assistant-output";
import { reconcileConversationSummaries } from "./src/ai/conversation-summaries";
import { consumeEventDelivery, dispatchApplicationEvents } from "./src/events";
import { activityOutputResponse } from "./src/events/activity-output";
export { ActivityHub } from "./src/events/activity-hub";
export { RecordingProcessingWorkflow } from "./recording-workflow";
export { SummaryAgent, SummaryWorkflow } from "./src/ai/summary";
export { AssistantAgent } from "./src/ai/assistant-runtime";
export { ResearchAgent } from "./src/ai/research/agent-runtime";
export { ResearchWorkflowAgent, ResearchInvestigationWorkflow } from "./src/ai/research/agent";
export { ResearchWorkflow } from "./src/ai/research/workflow";
export { ResearchRunWorkflow } from "./src/ai/research/runs/workflow";
export { ConversationSummaryWorkflow } from "./src/ai/conversation-summaries";

// Generated JS inference varies before/after builds; use OpenNext's public
// Worker contract rather than its generated catch-all internal return types.
const applicationHandler: ExportedHandler<CloudflareEnv> = handler;

function requestRoute(path: string): string {
  if (
    /^\/api\/(?:health|session|activity\/output|assistant\/output|auth\/sign-in|auth\/sign-out)$/.test(
      path,
    )
  )
    return path;
  if (path.startsWith("/api/processing-callback/"))
    return "/api/processing-callback/:workspace/:run";
  if (path.startsWith("/api/recording-media/"))
    return "/api/recording-media/:workspace/:note/:recording";
  if (path.startsWith("/api/workspaces/")) return "/api/workspaces/:workspace/:resource";
  if (path.startsWith("/api/")) return "/api/:procedure";
  return "application page or asset";
}

// One Workers-native telemetry provider wraps the actual OpenNext request
// lifecycle. Next's Node development server deliberately does not register it.
export default instrumentWorker<CloudflareEnv>({
  ...applicationHandler,
  async fetch(request, env, ctx) {
    return traceOperation("worker.fetch", async () => {
      const url = new URL(request.url);
      const route = requestRoute(url.pathname);
      enrichOperation({
        "request.id": crypto.randomUUID(),
        "http.request.method": request.method,
        "http.route": route,
        "voidnote.request.purpose": `${request.method} ${route}`,
      });
      if (new URL(request.url).pathname === "/api/activity/output") {
        return activityOutputResponse(request, env);
      }
      if (new URL(request.url).pathname === "/api/assistant/output") {
        return assistantOutputResponse(request, env, ctx);
      }

      if (!applicationHandler.fetch) {
        reportDiagnostic({
          operation: "worker.fetch",
          outcome: "failed",
          details: { reason: "application_handler_missing" },
        });
        return new Response("Application handler unavailable.", { status: 503 });
      }

      return applicationHandler.fetch(request, env, ctx);
    });
  },
  async scheduled(_event, env) {
    const dispatchers = [
      ["events.dispatch", dispatchApplicationEvents],
      ["recording.dispatch", dispatchRecordingOutbox],
      ["summary.dispatch", dispatchSummaryOutbox],
      ["assistant.dispatch", dispatchAssistantOutbox],
      ["research.reconcile", reconcileResearch],
      ["research.runs.reconcile", reconcileResearchRuns],
      ["assistant.artifacts.dispatch", dispatchAssistantArtifacts],
      ["conversation.summary.reconcile", reconcileConversationSummaries],
    ] as const;
    await traceOperation("worker.scheduled", async () => {
      const outcomes = await Promise.allSettled(
        dispatchers.map(async ([operation, dispatch]) => {
          try {
            await traceOperation(`worker.scheduled.${operation}`, async () => {
              await dispatch(env);
            });
          } catch (error) {
            reportDiagnostic({
              operation,
              outcome: "retry",
              error,
              details: { stage: "scheduled_dispatch" },
            });
            throw error;
          }
        }),
      );
      // Keep the invocation alive for every started lane. A rejected dispatcher
      // must not cut off independent exports, cleanup or usage settlement.
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" ? [outcome.reason as unknown] : [],
      );
      if (failures.length) {
        throw new AggregateError(failures, "Scheduled dispatch failed");
      }
    });
  },
  async queue(batch, env, ctx) {
    for (const message of batch.messages) {
      let hint: (() => Promise<void>) | undefined;
      try {
        hint = await traceOperation("worker.queue.delivery", () =>
          consumeEventDelivery(env, message.body),
        );
      } catch (error) {
        reportDiagnostic({
          operation: "worker.queue.delivery",
          outcome: "retry",
          error,
          details: { stage: "consume", attempt: message.attempts },
        });
        message.retry();
        continue;
      }

      message.ack();
      if (hint) {
        ctx.waitUntil(hint());
      }
    }
  },
});
