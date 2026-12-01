import { z } from "zod";

import { withJobDatabase } from "../ai/jobs";
import { notifySummaryRuntime, type SummaryNotificationBinding } from "../ai/summary/notification";
import { readSummaryPolicy } from "../config/summary";
import { readResearchRunPolicy } from "../config/research-runs";
import type { ResearchPolicyEnvironment } from "../config/research";
import { admitSummaryResearch } from "../db/research/summary-admission";
import { createActivityRepository } from "../db/activity";
import { createAnalysisRepository } from "../db/analysis";
import { createResearchMemoryOperations } from "../db/assistant";
import { WorkspaceError } from "../contracts/workspace";
import { ObsoleteResearchMemorySourceError } from "../contracts/assistant";
import { activityHubName } from "../contracts/activity";
import { reportDiagnostic } from "../telemetry/diagnostics";
import { withTraceContext } from "../telemetry/context";
import { executionTrace } from "../telemetry/execution";

const deliveryMessageSchema = z.object({ deliveryId: z.uuid() }).strict();

type EventEnvironment = Pick<Cloudflare.Env, "HYPERDRIVE"> &
  ResearchPolicyEnvironment & {
    RESEARCH_AUTO_ENABLED?: string;
    RESEARCH_AGENT_ENABLED?: string;
    RESEARCH_INVESTIGATION_WORKFLOW?: unknown;
    RESEARCH_WORKFLOW_AGENT?: unknown;
    RESEARCH_RUN_WORKFLOW?: unknown;
    AI?: unknown;
    EVENT_QUEUE?: Queue<{ deliveryId: string }>;
    ACTIVITY_HUB?: Cloudflare.Env["ACTIVITY_HUB"];
    SUMMARY_AUTO_ENABLED?: string;
    SUMMARY_AGENT?: SummaryNotificationBinding;
    SUMMARY_ENABLED?: string;
    SUMMARY_MODEL?: string;
    SUMMARY_BUDGET_ID?: string;
    SUMMARY_REASONING_EFFORT?: string;
  };

export async function consumeEventDelivery(env: EventEnvironment, value: unknown) {
  const message = deliveryMessageSchema.parse(value);
  const claim = await withJobDatabase(env, (db) =>
    createActivityRepository(db).claim(message.deliveryId),
  );
  if (!claim) return;
  return withTraceContext(claim.traceContext, () =>
    executionTrace(
      env,
      { workspaceId: claim.event.workspaceId },
      `event.${claim.subscriber}`,
      async () => {
        let queuedSummaryId: string | undefined;
        try {
          if (claim.subscriber === "activity-v1") {
            await withJobDatabase(env, (db) => createActivityRepository(db).notify(claim.event));
            if (env.ACTIVITY_HUB) {
              // The saved feed is authoritative even if this wakeup is lost.
              await env.ACTIVITY_HUB.getByName(
                activityHubName(claim.event.workspaceId, claim.event.actorId),
              )
                .publish()
                .catch((error) => {
                  reportDiagnostic({
                    operation: "events.activity_wakeup",
                    outcome: "deferred",
                    error,
                    scope: { workspaceId: claim.event.workspaceId, deliveryId: claim.id },
                    details: { stage: "publish" },
                  });
                });
            }
          } else if (claim.subscriber === "research-memory-v1") {
            const event = claim.event;
            if (!event.runId) {
              throw new Error("Research memory delivery requires a canonical run identity.");
            }
            try {
              await withJobDatabase(env, (db) =>
                createResearchMemoryOperations(db).rememberPublishedRun(
                  { id: event.actorId, email: null },
                  event.workspaceId,
                  event.runId!,
                ),
              );
            } catch (error) {
              if (
                !(error instanceof ObsoleteResearchMemorySourceError) &&
                (!(error instanceof WorkspaceError) ||
                  !["not_found", "forbidden"].includes(error.code))
              ) {
                throw error;
              }
              reportDiagnostic({
                operation: "events.research_memory",
                outcome: "skipped",
                error,
                scope: { workspaceId: event.workspaceId, runId: event.runId },
                details: {
                  stage: "publication",
                  reason:
                    error instanceof ObsoleteResearchMemorySourceError
                      ? error.reason
                      : "deleted_or_revoked_scope",
                },
              });
            }
          } else if (claim.subscriber === "automatic-research-v1") {
            const configured =
              env.RESEARCH_AUTO_ENABLED === "true" ? readResearchRunPolicy(env, true) : null;
            const policy = configured?.sourceProvider === "firecrawl" ? configured : null;
            const outcome = await withJobDatabase(env, (db) =>
              admitSummaryResearch(db, claim.event, policy),
            );
            if (!policy || outcome.status === "obsolete") {
              reportDiagnostic({
                operation: "events.automatic_research",
                outcome: "skipped",
                scope: { workspaceId: claim.event.workspaceId },
                details: {
                  stage: "admission",
                  reason:
                    outcome.status === "obsolete" ? "obsolete_source" : "disabled_or_unconfigured",
                },
              });
            }
          } else if (claim.subscriber === "automatic-summary-v1") {
            const event = claim.event;
            if (env.SUMMARY_AUTO_ENABLED !== "true") {
              reportDiagnostic({
                operation: "events.automatic_summary",
                outcome: "skipped",
                scope: {
                  workspaceId: event.workspaceId,
                  ...(event.noteId ? { noteId: event.noteId } : {}),
                  ...(event.runId ? { runId: event.runId } : {}),
                },
                details: { stage: "admission", reason: "disabled" },
              });
            } else {
              const policy = readSummaryPolicy(env);
              const { noteId, runId, generation } = event;
              if (policy && noteId && runId && generation !== undefined) {
                try {
                  const job = await withJobDatabase(env, (db) =>
                    createAnalysisRepository(db).request(
                      { id: event.actorId, email: null },
                      event.workspaceId,
                      { commandId: event.id, noteId },
                      policy,
                      { runId, generation },
                    ),
                  );
                  if (job.status === "queued") {
                    queuedSummaryId = job.id;
                  }
                } catch (error) {
                  // Deleted/stale sources are obsolete events, not jobs to keep retrying.
                  if (
                    !(error instanceof WorkspaceError) ||
                    !["conflict", "not_found", "forbidden"].includes(error.code)
                  ) {
                    throw error;
                  }
                  reportDiagnostic({
                    operation: "events.automatic_summary",
                    outcome: "skipped",
                    error,
                    scope: { workspaceId: event.workspaceId, noteId, runId },
                    details: { stage: "admission", reason: "obsolete_source" },
                  });
                }
              } else {
                reportDiagnostic({
                  operation: "events.automatic_summary",
                  outcome: "skipped",
                  scope: {
                    workspaceId: event.workspaceId,
                    ...(noteId ? { noteId } : {}),
                    ...(runId ? { runId } : {}),
                  },
                  details: {
                    stage: "admission",
                    reason: policy ? "missing_event_input" : "missing_policy",
                  },
                });
              }
            }
          } else {
            throw Object.assign(new Error("No handler for this event subscriber."), {
              code: "unsupported_subscriber",
            });
          }
          await withJobDatabase(env, (db) =>
            createActivityRepository(db).complete(claim.id, claim.leaseId),
          );
          if (queuedSummaryId) {
            const key = { workspaceId: claim.event.workspaceId, jobId: queuedSummaryId };
            return () => notifySummaryRuntime(env.SUMMARY_AGENT, key);
          }
        } catch (error) {
          reportDiagnostic({
            operation: "events.delivery",
            outcome: "retry",
            error,
            scope: { deliveryId: claim.id, workspaceId: claim.event.workspaceId },
            details: { stage: "consume", attempt: claim.attempts },
          });
          await withJobDatabase(env, (db) =>
            createActivityRepository(db).retry(claim.id, claim.leaseId, claim.attempts),
          );
          // Durable retry state owns backoff. A duplicate message cannot bypass it.
        }
      },
    ),
  );
}

export async function dispatchApplicationEvents(env: EventEnvironment) {
  const pending = await withJobDatabase(env, (db) =>
    createActivityRepository(db).reserveDispatch(),
  );
  const hints: Promise<void>[] = [];
  for (const delivery of pending) {
    if (!env.EVENT_QUEUE) {
      // Local/incremental deployment fallback uses the exact same receipt path.
      // Let a retry-persistence failure reach the scheduled invocation owner.
      const hint = await consumeEventDelivery(env, { deliveryId: delivery.id });
      if (hint) {
        hints.push(hint());
      }
      continue;
    }

    try {
      await env.EVENT_QUEUE.send({ deliveryId: delivery.id });
    } catch (error) {
      reportDiagnostic({
        operation: "events.dispatch",
        outcome: "retry",
        error,
        scope: { deliveryId: delivery.id },
        details: { stage: "enqueue" },
      });
    }
  }
  await Promise.all(hints);
}
