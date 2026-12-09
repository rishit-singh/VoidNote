"use client";

import { useMemo, useSyncExternalStore } from "react";

import {
  ASSISTANT_OUTPUT_LEASE_MS,
  ASSISTANT_OUTPUT_POLICY,
  ASSISTANT_OUTPUT_PROTOCOL,
  assistantOutputFrameSchema,
  assistantOutputLeaseSchema,
  type AssistantOutputScope,
} from "@/contracts/assistant";
import { ApiError, asApiError } from "@/lib/api-error";
import { getQueryRuntime } from "@/lib/query-runtime";
import { reportDiagnostic } from "@/telemetry/diagnostics";
import { refreshAssistantOutput, requestAssistantThreadOutputLease } from "@/queries/assistant";
import { assistantOutputOwner } from "@/queries/assistant-output";

const outputPolicy = {
  maxFrameCharacters: 400_000, // Includes worst-case JSON escaping of a 64,000-character snapshot.
  maxConnections: 24,
  maxConsecutiveFailures: 3,
  reconnectDelayMs: 1_000,
  maxReconnectDelayMs: 8_000,
  maxSessionMs: 10 * 60_000,
} as const;

type OutputHandlers = {
  message: (data: unknown) => void;
  error: () => void;
  close: () => void;
};
type OutputConnection = { close: () => void };
type OutputLease = ReturnType<typeof assistantOutputLeaseSchema.parse>;
type OutputSession = {
  scope: AssistantOutputScope;
  origin: string;
  lease: () => Promise<OutputLease>;
  connect: (url: string, protocols: string[], handlers: OutputHandlers) => OutputConnection;
  schedule: (callback: () => void, milliseconds: number) => () => void;
  now: () => number;
  isCurrent: () => boolean;
  onText: (text: string | null) => void;
  onTerminal: () => void | Promise<void>;
};

/**
 * One disposable, read-only socket resource. The only view data is a bounded
 * replacement snapshot; there is no message cache, send command or replay path.
 * Exported for deterministic lifecycle tests with injected transports/timers.
 */
export function observeAssistantOutput(session: OutputSession) {
  let stopped = false;
  let sequence = 0;
  let connections = 0;
  let failures = 0;
  let socket: OutputConnection | null = null;
  let cancelLeaseTimer: (() => void) | null = null;
  let cancelReconnect: (() => void) | null = null;
  let cancelSessionTimer: (() => void) | null = null;
  const current = () => !stopped && session.isCurrent();

  const disconnect = () => {
    sequence++;
    cancelLeaseTimer?.();
    cancelLeaseTimer = null;
    const previous = socket;
    socket = null;
    previous?.close();
  };
  const stop = () => {
    stopped = true;
    cancelReconnect?.();
    cancelReconnect = null;
    cancelSessionTimer?.();
    cancelSessionTimer = null;
    disconnect();
  };
  const fallback = () => {
    if (current()) session.onText(null);
    stop();
  };
  const reconnect = (failed: boolean) => {
    if (!current()) {
      stop();
      return;
    }
    session.onText(null);
    disconnect();
    if (failed) failures++;
    else failures = 0;
    if (
      connections >= outputPolicy.maxConnections ||
      failures >= outputPolicy.maxConsecutiveFailures
    ) {
      stop();
      return;
    }
    const delay = Math.min(
      outputPolicy.reconnectDelayMs * 2 ** Math.max(0, failures - 1),
      outputPolicy.maxReconnectDelayMs,
    );
    cancelReconnect = session.schedule(() => {
      cancelReconnect = null;
      void connect();
    }, delay);
  };
  const connect = async () => {
    if (!current()) {
      stop();
      return;
    }
    connections++;
    const attempt = ++sequence;
    const ownsConnection = () => {
      if (!current()) {
        stop();
        return false;
      }
      return sequence === attempt;
    };
    try {
      const lease = assistantOutputLeaseSchema.parse(await session.lease());
      if (!ownsConnection()) return;
      const remaining = Math.min(
        Date.parse(lease.expiresAt) - session.now(),
        ASSISTANT_OUTPUT_LEASE_MS,
      );
      if (remaining <= 0) {
        reconnect(true);
        return;
      }
      const expiresAt = session.now() + remaining;
      const url = new URL("/api/assistant/output", session.origin);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.search = new URLSearchParams(session.scope).toString();
      const connection = session.connect(url.href, [ASSISTANT_OUTPUT_PROTOCOL, lease.ticket], {
        message: (data) => {
          if (!ownsConnection()) return;
          if (typeof data !== "string" || data.length > outputPolicy.maxFrameCharacters) {
            fallback();
            return;
          }
          let value: unknown;
          try {
            value = JSON.parse(data) as unknown;
          } catch {
            fallback();
            return;
          }
          const parsed = assistantOutputFrameSchema.safeParse(value);
          if (!parsed.success) {
            fallback();
            return;
          }
          const frame = parsed.data;
          if (frame.turnId !== session.scope.turnId) return;
          if (frame.type === "snapshot") {
            failures = 0;
            session.onText(frame.text || null);
            return;
          }
          if (frame.status !== "succeeded") session.onText(null);
          // Even "succeeded" remains provisional until the SQL history publishes.
          stop();
          if (session.isCurrent()) {
            void (async () => {
              await session.onTerminal();
            })().catch((error: unknown) => {
              reportDiagnostic({
                operation: "assistant-output.terminal-refresh",
                outcome: "failed",
                error,
                scope: {
                  workspaceId: session.scope.workspaceId,
                  turnId: session.scope.turnId,
                  operationId: session.scope.threadId,
                },
              });
            });
          }
        },
        error: () => {
          if (ownsConnection()) reconnect(true);
        },
        close: () => {
          if (ownsConnection()) reconnect(session.now() < expiresAt);
        },
      });
      if (!ownsConnection()) {
        connection.close();
        return;
      }
      socket = connection;
      cancelLeaseTimer = session.schedule(() => {
        if (ownsConnection()) reconnect(false);
      }, remaining);
    } catch (error) {
      if (!ownsConnection()) return;
      const failure = asApiError(error);
      if (failure instanceof ApiError && (failure.status < 500 || failure.status === 501)) {
        // Disabled/unauthorized output simply leaves the existing SQL polling UI.
        fallback();
      } else {
        reconnect(true);
      }
    }
  };

  cancelSessionTimer = session.schedule(fallback, outputPolicy.maxSessionMs);
  void connect();
  return stop;
}

function connectBrowserThreadOutput(
  url: string,
  protocols: string[],
  handlers: {
    open: () => void;
    message: (data: unknown) => void;
    error: () => void;
    close: (code?: number) => void;
  },
) {
  const socket = new WebSocket(url, protocols);
  const open = () => handlers.open();
  const message = (event: MessageEvent<unknown>) => handlers.message(event.data);
  const close = (event: CloseEvent) => handlers.close(event.code);
  socket.addEventListener("open", open);
  socket.addEventListener("message", message);
  socket.addEventListener("error", handlers.error);
  socket.addEventListener("close", close);
  return {
    send: (data: string) => {
      if (socket.readyState !== WebSocket.OPEN) {
        throw new Error("Assistant output connection is not open.");
      }
      if (
        socket.bufferedAmount + new TextEncoder().encode(data).byteLength >
        ASSISTANT_OUTPUT_POLICY.maxQueuedBytes
      ) {
        throw new Error("Assistant output control queue exceeded its limit.");
      }
      socket.send(data);
    },
    close: () => {
      socket.removeEventListener("open", open);
      socket.removeEventListener("message", message);
      socket.removeEventListener("error", handlers.error);
      socket.removeEventListener("close", close);
      socket.close();
    },
  };
}

export function useAssistantOutput({
  workspaceId,
  noteId,
  threadId,
  turnId,
  disabled,
}: {
  workspaceId: string;
  noteId: string | null;
  threadId: string;
  turnId: string | undefined;
  disabled: boolean;
}) {
  const runtime = getQueryRuntime();
  const verifiedThread = runtime.queryClient
    .getQueryData(runtime.trpc.assistant.threads.queryKey({ workspaceId, noteId }))
    ?.some((thread) => thread.id === threadId && thread.noteId === noteId);
  const threadScope = useMemo(
    () =>
      !disabled && verifiedThread && runtime.identity?.workspaceId === workspaceId
        ? { runtime, noteId, scope: { workspaceId, threadId } }
        : null,
    [disabled, noteId, runtime, threadId, verifiedThread, workspaceId],
  );
  const owner = useMemo(() => {
    if (!threadScope) return null;
    return assistantOutputOwner({
      runtime: threadScope.runtime,
      scope: threadScope.scope,
      origin: typeof window === "undefined" ? "" : window.location.origin,
      lease: () => requestAssistantThreadOutputLease(threadScope.scope, threadScope.runtime),
      connect: connectBrowserThreadOutput,
      schedule: (callback, milliseconds) => {
        const timer = window.setTimeout(callback, milliseconds);
        return () => window.clearTimeout(timer);
      },
      now: Date.now,
      isCurrent: () => getQueryRuntime() === threadScope.runtime,
      onConnectionChange: (connected) => {
        if (connected || getQueryRuntime() !== threadScope.runtime) return;
        const filter = threadScope.runtime.trpc.assistant.history.infiniteQueryFilter({
          workspaceId: threadScope.scope.workspaceId,
          threadId: threadScope.scope.threadId,
        });
        void threadScope.runtime.queryClient
          .cancelQueries(filter)
          .then(() => {
            if (getQueryRuntime() === threadScope.runtime) {
              return threadScope.runtime.queryClient.invalidateQueries(filter);
            }
          })
          .catch((error: unknown) => {
            reportDiagnostic({
              operation: "assistant-output.fallback-refresh",
              outcome: "failed",
              error,
              scope: {
                workspaceId: threadScope.scope.workspaceId,
                operationId: threadScope.scope.threadId,
              },
            });
          });
      },
      onTerminal: (completedTurnId, status) =>
        refreshAssistantOutput(
          {
            ...threadScope.scope,
            turnId: completedTurnId,
            noteId: threadScope.noteId,
            status,
          },
          threadScope.runtime,
        ),
    });
  }, [threadScope]);

  const text = useSyncExternalStore(
    owner?.subscribe ?? (() => () => {}),
    () => (owner && turnId ? owner.text(turnId) : null),
    () => null,
  );
  // The panel selects the exact pending/accepted/history turn. History can lag
  // native output, and succeeded text stays provisional until its saved message
  // replaces it. The verified thread and runtime identity still gate the socket.
  return { text, firstTextReceivedAt: owner?.firstTextReceivedAt(turnId) ?? null };
}
