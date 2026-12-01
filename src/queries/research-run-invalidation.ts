import type { QueryFilters } from "@tanstack/react-query";

import type { QueryRuntime } from "@/lib/query-runtime";

/** A completion batch refreshes each observed run and the shared task list once.
 * Cancel first so an initial, data-less read cannot publish pre-event state.
 */
export async function invalidateResearchRunQueries(
  runtime: QueryRuntime,
  workspaceId: string,
  runIds: string[] | undefined,
  isCurrent: () => boolean,
) {
  if (!isCurrent()) {
    return;
  }

  const { queryClient, trpc } = runtime;
  const scope = { workspaceId };
  const filters: QueryFilters[] = [
    trpc.researchRuns.list.queryFilter(scope),
    trpc.researchRuns.listItems.queryFilter(scope),
    ...(runIds
      ? [...new Set(runIds)].flatMap((runId) => [
          trpc.researchRuns.get.queryFilter({ ...scope, runId }),
          trpc.researchRuns.status.queryFilter({ ...scope, runId }),
        ])
      : [trpc.researchRuns.get.queryFilter(scope), trpc.researchRuns.status.queryFilter(scope)]),
  ];

  await Promise.all(filters.map((filter) => queryClient.cancelQueries(filter)));

  if (isCurrent()) {
    await Promise.all(filters.map((filter) => queryClient.invalidateQueries(filter)));
  }
}
