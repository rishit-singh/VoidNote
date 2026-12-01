"use client";

import type { InfiniteData } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";

import type { AppRouter } from "@/contracts/rpc";
import { getQueryRuntime } from "@/lib/query-runtime";

type RejectedAdmissionsPage = inferRouterOutputs<AppRouter>["assistant"]["rejectedAdmissions"];

/** Archived DO acknowledgements are independent of the canonical SQL message order. */
export function assistantRejectedAdmissionsQueryOptions(
  workspaceId: string,
  threadId: string,
  verifiedThread: boolean,
  revision: string | null = null,
) {
  const runtime = getQueryRuntime();
  const enabled = verifiedThread && !!threadId && runtime.identity?.workspaceId === workspaceId;
  const filter = runtime.trpc.assistant.rejectedAdmissions.infiniteQueryFilter({
    workspaceId,
    threadId,
    limit: 20,
  });
  const previous = enabled
    ? runtime.queryClient
        .getQueriesData<InfiniteData<RejectedAdmissionsPage, string | null>>(filter)
        .filter(([, data]) => !!data)
        .sort(
          ([left], [right]) =>
            (runtime.queryClient.getQueryState(right)?.dataUpdatedAt ?? 0) -
            (runtime.queryClient.getQueryState(left)?.dataUpdatedAt ?? 0),
        )[0]
    : undefined;

  return runtime.trpc.assistant.rejectedAdmissions.infiniteQueryOptions(
    { workspaceId, threadId, limit: 20, ...(revision ? { revision } : {}) },
    {
      enabled,
      staleTime: 0,
      // A revision is a refresh hint, not a historical snapshot. Retain scoped
      // loaded rows even if the new read fails; placeholderData would drop them.
      initialData: () => previous?.[1],
      initialDataUpdatedAt: () =>
        previous ? runtime.queryClient.getQueryState(previous[0])?.dataUpdatedAt : undefined,
      trpc: { abortOnUnmount: true },
      getNextPageParam: (page) => page.nextCursor ?? undefined,
      // Ordinary history polling carries the new revision. No archive timer.
    },
  );
}
