"use client";

import { queryPolicy } from "@/config/query";
import { getQueryRuntime } from "@/lib/query-runtime";
export {
  createActivityNotificationTracker,
  isBackgroundCompletion,
  safeActivityHref,
} from "./activity-notifications";

export const ACTIVITY_PAGE_SIZE = 20;
export const ACTIVITY_POLL_INTERVAL_MS = 20_000;
// Recover a missed wake without competing with every healthy socket notification.
export const ACTIVITY_HEALTHY_POLL_INTERVAL_MS = 5 * 60_000;
export const ACTIVITY_WAKE_COALESCE_MS = 50;

export function activityPageQueryOptions(workspaceId: string, before?: string) {
  return getQueryRuntime().trpc.activity.list.queryOptions(
    {
      workspaceId,
      limit: ACTIVITY_PAGE_SIZE,
      ...(before ? { before } : {}),
    },
    {
      enabled: !!workspaceId,
      staleTime: before ? Infinity : queryPolicy.staleTimeMs,
      refetchInterval: false,
      ...(before ? { refetchOnWindowFocus: false, refetchOnReconnect: false } : {}),
      trpc: { abortOnUnmount: true },
    },
  );
}

export function activityChangesQueryOptions(
  workspaceId: string,
  after: string,
  socketHealthy: boolean,
) {
  return getQueryRuntime().trpc.activity.changes.queryOptions(
    { workspaceId, after },
    {
      enabled: !!workspaceId && !!after,
      // Completed pages seed the next cursor as caught up. Only a wake, real
      // reconnect/focus or the safety poll should read that cursor again.
      staleTime: Infinity,
      refetchOnWindowFocus: "always",
      refetchOnReconnect: "always",
      refetchInterval: socketHealthy
        ? ACTIVITY_HEALTHY_POLL_INTERVAL_MS
        : ACTIVITY_POLL_INTERVAL_MS,
      trpc: { abortOnUnmount: true },
    },
  );
}
