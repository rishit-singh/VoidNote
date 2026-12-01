import type { ResearchRunListItem } from "../contracts/research/runs";

/** Browser polling only; durable execution policy remains pinned on the run. */
export const researchPollingPolicy = {
  activeIntervalMs: 5_000,
  queuedMaxIntervalMs: 30_000,
} as const;

export function researchPollingInterval(
  runs: readonly Pick<ResearchRunListItem, "status" | "updatedAt">[],
  now = Date.now(),
): number | false {
  if (runs.some((run) => run.status === "running")) {
    return researchPollingPolicy.activeIntervalMs;
  }

  const queued = runs.filter((run) => run.status === "queued");
  if (!queued.length) {
    return false;
  }

  const unchangedMs = Math.max(
    0,
    Math.min(...queued.map((run) => now - Date.parse(run.updatedAt))),
  );

  return Math.min(
    researchPollingPolicy.queuedMaxIntervalMs,
    researchPollingPolicy.activeIntervalMs *
      2 ** Math.min(3, Math.floor(unchangedMs / researchPollingPolicy.queuedMaxIntervalMs)),
  );
}
