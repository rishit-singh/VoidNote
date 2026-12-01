"use client";

import { MutationObserver } from "@tanstack/react-query";

import { queryPolicy } from "@/config/query";
import { researchPollingInterval } from "@/config/research-polling";
import type {
  ResearchRunDetail,
  ResearchRunListInput,
  ResearchRunListItem,
  ResearchRunStatus,
} from "@/contracts/research/runs";
import { researchRunListItem } from "@/contracts/research/runs";
import { rpcCall } from "@/lib/api-error";
import { getQueryRuntime, type QueryRuntime } from "@/lib/query-runtime";
import { reportDiagnostic } from "@/telemetry/diagnostics";

import { invalidateResearchRunQueries } from "./research-run-invalidation";

export function isResearchRunActive(status: ResearchRunStatus | undefined) {
  return status === "queued" || status === "running";
}

export function researchRunQueryOptions(workspaceId: string, runId: string) {
  const runtime = getQueryRuntime();

  return runtime.trpc.researchRuns.get.queryOptions(
    { workspaceId, runId },
    {
      enabled: !!workspaceId && !!runId && runtime.identity?.workspaceId === workspaceId,
      staleTime: queryPolicy.staleTimeMs,
      trpc: { abortOnUnmount: true },
      structuralSharing: (previous, incoming) =>
        preferCurrent(previous as RunCache, incoming as ResearchRunDetail),
    },
  );
}

export function researchRunStatusQueryOptions(
  workspaceId: string,
  runId: string,
  detail: ResearchRunDetail | undefined,
) {
  const runtime = getQueryRuntime();
  const options = runtime.trpc.researchRuns.status.queryOptions(
    { workspaceId, runId },
    {
      enabled: !!detail && runtime.identity?.workspaceId === workspaceId,
      staleTime: queryPolicy.staleTimeMs,
      trpc: { abortOnUnmount: true },
      refetchInterval: (query) =>
        researchPollingInterval(query.state.data ? [query.state.data] : detail ? [detail] : []),
      refetchIntervalInBackground: false,
      structuralSharing: (previous, incoming) =>
        preferCurrent(previous as ResearchRunListItem | undefined, incoming as ResearchRunListItem),
    },
  );
  const queryFn = options.queryFn;

  return {
    ...options,
    queryFn: async (context: Parameters<Exclude<typeof queryFn, symbol | undefined>>[0]) => {
      if (typeof queryFn !== "function") {
        throw new Error("Research status query is unavailable.");
      }

      const incoming = await queryFn(context);
      if (runtime !== getQueryRuntime() || context.signal.aborted) {
        return incoming;
      }

      const detailKey = runtime.trpc.researchRuns.get.queryKey({ workspaceId, runId });
      const filter = { queryKey: detailKey };
      const saved = runtime.queryClient.getQueryData<ResearchRunDetail>(detailKey);
      const previousStatus = runtime.queryClient.getQueryData(options.queryKey);
      const refreshInFlight =
        runtime.queryClient.getQueryState(detailKey)?.fetchStatus === "fetching" &&
        previousStatus &&
        Date.parse(previousStatus.updatedAt) >= Date.parse(incoming.updatedAt);

      if (
        saved &&
        Date.parse(incoming.updatedAt) > Date.parse(saved.updatedAt) &&
        !refreshInFlight
      ) {
        // Status is an invalidation signal, never a replacement for saved evidence.
        void runtime.queryClient
          .cancelQueries(filter)
          .then(async () => {
            if (runtime === getQueryRuntime()) {
              await runtime.queryClient.invalidateQueries(filter);
            }
          })
          .catch((error: unknown) => {
            reportDiagnostic({
              operation: "research-run.detail-refresh",
              outcome: "failed",
              error,
              scope: { workspaceId, runId },
            });
          });
      }

      return incoming;
    },
  };
}

export function researchRunListQueryOptions(
  workspaceId: string,
  input: ResearchRunListInput & { noteId?: string; threadId?: string },
) {
  const runtime = getQueryRuntime();

  return runtime.trpc.researchRuns.listItems.queryOptions(
    { workspaceId, ...input },
    {
      enabled: !!workspaceId && runtime.identity?.workspaceId === workspaceId,
      staleTime: queryPolicy.staleTimeMs,
      trpc: { abortOnUnmount: true },
      refetchInterval: (query) => researchPollingInterval(query.state.data ?? []),
      refetchIntervalInBackground: false,
      structuralSharing: (previous, incoming) => {
        const current = previous as ResearchRunListItem[] | undefined;

        return (incoming as ResearchRunListItem[]).map((run) =>
          preferCurrent(
            current?.find((item) => item.id === run.id),
            run,
          ),
        );
      },
    },
  );
}

type RunCache = ResearchRunDetail | undefined;

function preferCurrent<T extends ResearchRunListItem>(current: T | undefined, incoming: T): T {
  if (!current) {
    return incoming;
  }

  if (current.status === "completed" && incoming.status !== "completed") {
    return current;
  }

  if (Date.parse(current.updatedAt) > Date.parse(incoming.updatedAt)) {
    return current;
  }

  return incoming;
}

function publishRun(runtime: QueryRuntime, incoming: ResearchRunDetail) {
  const { queryClient, trpc } = runtime;
  const detailKey = trpc.researchRuns.get.queryKey({
    workspaceId: incoming.workspaceId,
    runId: incoming.id,
  });
  const detail = preferCurrent(queryClient.getQueryData<ResearchRunDetail>(detailKey), incoming);
  queryClient.setQueryData<ResearchRunDetail>(detailKey, detail);

  const statusKey = trpc.researchRuns.status.queryKey({
    workspaceId: incoming.workspaceId,
    runId: incoming.id,
  });
  queryClient.setQueryData<ResearchRunListItem>(statusKey, (current) =>
    preferCurrent(current, researchRunListItem(detail)),
  );

  const listFilter = trpc.researchRuns.listItems.queryFilter({ workspaceId: incoming.workspaceId });
  for (const [key, current] of queryClient.getQueriesData<ResearchRunListItem[]>(listFilter)) {
    if (!current?.some((run) => run.id === incoming.id)) {
      continue;
    }

    queryClient.setQueryData(
      key,
      current.map((run) =>
        run.id === incoming.id ? preferCurrent(run, researchRunListItem(detail)) : run,
      ),
    );
  }

  const legacyListFilter = trpc.researchRuns.list.queryFilter({
    workspaceId: incoming.workspaceId,
  });
  for (const [key, current] of queryClient.getQueriesData<ResearchRunDetail[]>(legacyListFilter)) {
    if (!current) {
      continue;
    }

    const existing = current.find((run) => run.id === incoming.id);
    if (!existing) {
      continue;
    }

    const next = preferCurrent(existing, detail);
    queryClient.setQueryData(
      key,
      current.map((run) => (run.id === incoming.id ? next : run)),
    );
  }

  return detail;
}

/** Cancel only publishes server acknowledgement; pending feedback stays in mutation state. */
export async function cancelResearchRun(workspaceId: string, runId: string) {
  const runtime = getQueryRuntime();
  if (runtime.identity?.workspaceId !== workspaceId) {
    throw new Error("This research run belongs to a previous workspace session.");
  }

  const { queryClient, trpc } = runtime;
  const detailFilter = trpc.researchRuns.get.queryFilter({ workspaceId, runId });
  const listFilter = trpc.researchRuns.list.queryFilter({ workspaceId });
  const itemsFilter = trpc.researchRuns.listItems.queryFilter({ workspaceId });
  const statusFilter = trpc.researchRuns.status.queryFilter({ workspaceId, runId });
  await Promise.all([
    queryClient.cancelQueries(detailFilter),
    queryClient.cancelQueries(listFilter),
    queryClient.cancelQueries(itemsFilter),
    queryClient.cancelQueries(statusFilter),
  ]);
  if (runtime !== getQueryRuntime()) {
    throw new Error("The workspace session changed before cancellation.");
  }

  const detailKey = trpc.researchRuns.get.queryKey({ workspaceId, runId });
  const previousDetail = queryClient.getQueryData<ResearchRunDetail>(detailKey);
  if (previousDetail?.status === "completed" || previousDetail?.status === "cancelled") {
    return previousDetail;
  }

  const mutation = new MutationObserver(
    queryClient,
    trpc.researchRuns.cancel.mutationOptions({ retry: false }),
  );

  try {
    const result = await rpcCall(() => mutation.mutate({ workspaceId, runId }));
    if (runtime !== getQueryRuntime()) {
      return result;
    }

    publishRun(runtime, result);

    return result;
  } finally {
    mutation.reset();
    void invalidateResearchRunQueries(
      runtime,
      workspaceId,
      [runId],
      () => runtime === getQueryRuntime() && runtime.identity?.workspaceId === workspaceId,
    ).catch((error: unknown) => {
      reportDiagnostic({
        operation: "research-run.invalidate",
        outcome: "failed",
        error,
        scope: { workspaceId, runId },
      });
    });
  }
}
