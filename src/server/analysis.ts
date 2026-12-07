import "server-only";

import { getCloudflareContext } from "@opennextjs/cloudflare";

import type { ContextReference } from "../ai/context";
import { readSummarySnapshot } from "../ai/context";
import { notifySummaryRuntime } from "../ai/summary/notification";
import { readSummaryPolicy } from "../config/summary";
import { summaryTrace } from "../telemetry/summary";

export function analysisPolicy() {
  const { env } = getCloudflareContext();

  return readSummaryPolicy(env);
}

export function traceSummaryAcceptance<T>(
  workspaceId: string,
  commandId: string,
  work: () => T | Promise<T>,
) {
  const { env } = getCloudflareContext();

  return summaryTrace(env, { workspaceId, jobId: commandId }, "request.accept", work);
}

// Binding RPC keeps Think/Workflows runtime imports out of the Next route bundle.
// This is only an acceleration: the committed job remains its durable outbox.
export function notifySummaryJob(workspaceId: string, jobId: string, cancel = false) {
  const { env, ctx } = getCloudflareContext();
  ctx.waitUntil(notifySummaryRuntime(env.SUMMARY_AGENT, { workspaceId, jobId }, cancel));
}

export async function summaryEvidence(
  workspaceId: string,
  jobId: string,
  snapshot: { reference: ContextReference; maxContextBytes: number },
) {
  const { env } = getCloudflareContext();
  const context = await readSummarySnapshot(
    env.RECORDING_ARTIFACTS,
    workspaceId,
    jobId,
    snapshot.reference,
    snapshot.maxContextBytes,
  );

  return { snapshotId: context.snapshotId, source: context.source, passages: context.passages };
}

export async function summaryCitationIndex(
  workspaceId: string,
  jobId: string,
  snapshot: { reference: ContextReference; maxContextBytes: number },
) {
  const evidence = await summaryEvidence(workspaceId, jobId, snapshot);

  return {
    snapshotId: evidence.snapshotId,
    source: evidence.source,
    citations: evidence.passages.map(({ evidenceId, startSeconds }) => ({
      evidenceId,
      startSeconds,
    })),
  };
}
