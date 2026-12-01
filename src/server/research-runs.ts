import "server-only";

import { getCloudflareContext } from "@opennextjs/cloudflare";

import { dispatchResearchRun } from "@/ai/research/runs";
import { readResearchRunPolicy } from "@/config/research-runs";
import type { RequestResearchRun, ResearchRunListInput } from "@/contracts/research/runs";
import type { Principal } from "@/contracts/workspace";
import { withDatabase } from "@/db/client";
import { createResearchRunsRepository } from "@/db/research";
import { reportDiagnostic } from "@/telemetry/diagnostics";

function repository<T>(
  work: (repo: ReturnType<typeof createResearchRunsRepository>) => Promise<T>,
) {
  return withDatabase((db) => work(createResearchRunsRepository(db)));
}

export async function requestResearchRun(principal: Principal, input: RequestResearchRun) {
  const { env, ctx } = getCloudflareContext();
  const policy = readResearchRunPolicy(env, !!input.factRequests);
  const run = await repository((repo) => repo.request(principal, input, policy));

  if (run.status === "queued") {
    ctx.waitUntil(
      dispatchResearchRun(env, { workspaceId: run.workspaceId, runId: run.id }).catch(
        (error: unknown) => {
          reportDiagnostic({
            operation: "research_run.dispatch",
            outcome: "deferred",
            error,
            scope: { workspaceId: run.workspaceId, runId: run.id },
          });
        },
      ),
    );
  }

  return run;
}

export function researchRunAvailability() {
  const policy = readResearchRunPolicy(getCloudflareContext().env, true);
  return {
    enabled: policy !== null,
    reason: policy ? null : "Contact research needs an enabled investigation agent and model.",
  };
}

export function readResearchRun(principal: Principal, workspaceId: string, runId: string) {
  return repository((repo) => repo.get(principal, workspaceId, runId));
}

export function readResearchRunStatus(principal: Principal, workspaceId: string, runId: string) {
  return repository((repo) => repo.status(principal, workspaceId, runId));
}

export function listResearchRunItems(
  principal: Principal,
  workspaceId: string,
  input: ResearchRunListInput,
) {
  return repository((repo) => repo.listItems(principal, workspaceId, input));
}

export function listResearchRuns(
  principal: Principal,
  workspaceId: string,
  input: ResearchRunListInput,
) {
  return repository((repo) => repo.list(principal, workspaceId, input));
}

export async function cancelResearchRun(principal: Principal, workspaceId: string, runId: string) {
  const run = await repository((repo) => repo.cancel(principal, workspaceId, runId));

  if (run.status === "cancelled") {
    try {
      const { env, ctx } = getCloudflareContext();
      ctx.waitUntil(
        dispatchResearchRun(env, { workspaceId, runId }, true).catch((error: unknown) => {
          reportDiagnostic({
            operation: "research_run.cancel",
            outcome: "deferred",
            error,
            scope: { workspaceId, runId },
            details: { stage: "runtime_cleanup" },
          });
        }),
      );
    } catch (error) {
      reportDiagnostic({
        operation: "research_run.cancel",
        outcome: "deferred",
        error,
        scope: { workspaceId, runId },
        details: { stage: "schedule_cleanup" },
      });
    }
  }

  return run;
}
