import "server-only";

import { getCloudflareContext } from "@opennextjs/cloudflare";

import { notifySummaryRuntime } from "../../ai/summary/notification";
import { readSummaryPolicy } from "../../config/summary";
import type { RequestSummary } from "../../contracts/analysis";
import analysis from "../../db/analysis";
import { withDatabase } from "../../db/client";
import { summaryTrace } from "../../telemetry/summary";
import type { JobInput, SummaryScope } from "./types";

async function request(input: SummaryScope & { command: RequestSummary }) {
  const { env, ctx } = getCloudflareContext();
  const policy = readSummaryPolicy(env);
  const job = await summaryTrace(
    env,
    { workspaceId: input.workspaceId, jobId: input.command.commandId },
    "request.accept",
    () =>
      withDatabase((db) =>
        analysis.create(db).request(input.principal, input.workspaceId, input.command, policy),
      ),
  );
  if (policy !== null && job.status === "queued") {
    // Runtime notification accelerates the already committed durable job.
    ctx.waitUntil(
      notifySummaryRuntime(env.SUMMARY_AGENT, { workspaceId: input.workspaceId, jobId: job.id }),
    );
  }

  return { job };
}

async function cancel(input: JobInput) {
  const job = await withDatabase((db) =>
    analysis.create(db).cancel(input.principal, input.workspaceId, input.jobId),
  );
  if (job.status === "cancelled") {
    const { env, ctx } = getCloudflareContext();
    ctx.waitUntil(
      notifySummaryRuntime(
        env.SUMMARY_AGENT,
        { workspaceId: input.workspaceId, jobId: job.id },
        true,
      ),
    );
  }

  return job;
}

const commands = { request, cancel };

export default commands;
