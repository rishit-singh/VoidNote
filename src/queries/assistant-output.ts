"use client";

import {
  ASSISTANT_OUTPUT_LEASE_MS,
  ASSISTANT_OUTPUT_POLICY,
  ASSISTANT_OUTPUT_PROTOCOL_V2,
  type AssistantOutputThreadScope,
  assistantOutputV2FrameSchema,
} from "@/contracts/assistant";
import { ApiError, asApiError } from "@/lib/api-error";
import type { QueryRuntime } from "@/lib/query-runtime";
import { reportDiagnostic } from "@/telemetry/diagnostics";

type SocketHandlers = {
  open: () => void;
  message: (data: unknown) => void;
  error: () => void;
  close: (code?: number) => void;
};

type Socket = { send: (data: string) => void; close: () => void };

type Lease = { ticket: string; expiresAt: string };

type TurnOutput = {
  streamId: string;
  cursor: number;
  text: string | null;
  firstTextReceivedAt: number | null;
  status: "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
};

export type AssistantOutputOwnerSession = {
  runtime: QueryRuntime;
  scope: AssistantOutputThreadScope;
  origin: string;
  lease: () => Promise<Lease>;
  connect: (url: string, protocols: string[], handlers: SocketHandlers) => Socket;
  schedule: (callback: () => void, milliseconds: number) => () => void;
  now: () => number;
  isCurrent: () => boolean;
  onConnectionChange?: (connected: boolean) => void;
  onTerminal: (
    turnId: string,
    status: "succeeded" | "failed" | "cancelled" | "interrupted",
  ) => void | Promise<void>;
};

const policy = {
  maxConnections: 24,
  maxConsecutiveFailures: 3,
  reconnectDelayMs: 1_000,
  maxReconnectDelayMs: 8_000,
  reauthorizeBeforeExpiryMs: 8_000,
  maxPendingTerminalRefreshes: 8,
} as const;

export class AssistantOutputOwner {
  #session: AssistantOutputOwnerSession;
  #listeners = new Set<() => void>();
  #outputs = new Map<string, TurnOutput>();
  #socket: Socket | null = null;
  #opened = false;
  #sequence = 0;
  #connections = 0;
  #failures = 0;
  #reconnectTimer: (() => void) | null = null;
  #reauthTimer: (() => void) | null = null;
  #stopped = false;
  #connecting = false;
  #terminals = new Map<string, { pending: boolean }>();
  #activate: () => void;

  constructor(session: AssistantOutputOwnerSession, activate: () => void = () => {}) {
    this.#session = session;
    this.#activate = activate;
  }

  subscribe = (listener: () => void) => {
    if (!this.#session.isCurrent()) {
      this.dispose();

      return () => {};
    }

    this.#activate();
    if (this.#stopped) {
      this.#stopped = false;
      this.#connections = 0;
      this.#failures = 0;
      this.#outputs.clear();
    }

    this.#listeners.add(listener);
    this.#ensureConnection();

    return () => {
      this.#listeners.delete(listener);
      if (!this.#session.isCurrent()) {
        this.dispose();
      }
    };
  };

  text(turnId: string | undefined): string | null {
    return this.#session.isCurrent() && turnId ? (this.#outputs.get(turnId)?.text ?? null) : null;
  }

  firstTextReceivedAt(turnId: string | undefined): number | null {
    return this.#session.isCurrent() && turnId
      ? (this.#outputs.get(turnId)?.firstTextReceivedAt ?? null)
      : null;
  }

  healthy(): boolean {
    return !this.#stopped && this.#opened && this.#session.isCurrent();
  }

  #notify() {
    for (const listener of this.#listeners) {
      listener();
    }
  }

  #ensureConnection() {
    if (this.#stopped || this.#connecting || this.#socket || this.#reconnectTimer) {
      return;
    }

    void this.#connect();
  }

  async #connect() {
    if (!this.#session.isCurrent()) {
      this.#stop();

      return;
    }

    this.#connecting = true;
    this.#connections++;
    const attempt = ++this.#sequence;
    const ownsAttempt = () => {
      if (!this.#session.isCurrent()) {
        this.#stop();

        return false;
      }

      return !this.#stopped && this.#sequence === attempt;
    };

    try {
      const lease = await this.#session.lease();
      if (!ownsAttempt()) {
        return;
      }

      const remaining = Math.min(
        Date.parse(lease.expiresAt) - this.#session.now(),
        ASSISTANT_OUTPUT_LEASE_MS,
      );
      if (remaining <= 0) {
        this.#reconnect(true);

        return;
      }

      const url = new URL("/api/assistant/output", this.#session.origin);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.search = new URLSearchParams(this.#session.scope).toString();
      this.#connectionId = crypto.randomUUID().replaceAll("-", "");
      let expiresAt = this.#session.now() + remaining;
      const connection = this.#session.connect(
        url.href,
        [ASSISTANT_OUTPUT_PROTOCOL_V2, lease.ticket],
        {
          open: () => {
            if (ownsAttempt()) {
              try {
                this.#requestReset(connection);
                this.#opened = true;
                this.#session.onConnectionChange?.(true);
                this.#notify();
              } catch (error) {
                reportDiagnostic({
                  operation: "assistant-output.resume",
                  outcome: "retry",
                  error,
                  scope: { workspaceId: this.#session.scope.workspaceId },
                });
                this.#reconnect(true);
              }
            }
          },
          message: (data) => {
            if (ownsAttempt()) {
              try {
                this.#receive(data, connection);
              } catch (error) {
                reportDiagnostic({
                  operation: "assistant-output.receive",
                  outcome: "retry",
                  error,
                  scope: { workspaceId: this.#session.scope.workspaceId },
                });
                this.#reconnect(true);
              }
            }
          },
          error: () => {
            if (!ownsAttempt()) {
              return;
            }

            reportDiagnostic({
              operation: "assistant-output.transport",
              outcome: "retry",
              scope: { workspaceId: this.#session.scope.workspaceId },
              details: { reason: "socket-error" },
            });
            this.#reconnect(true);
          },
          close: (code) => {
            if (!ownsAttempt()) {
              return;
            }

            if (code === 1008) {
              reportDiagnostic({
                operation: "assistant-output.transport",
                outcome: "deferred",
                scope: { workspaceId: this.#session.scope.workspaceId },
                details: { reason: "scope-revoked" },
              });
              this.#stop();
            } else {
              this.#reconnect(this.#session.now() < expiresAt);
            }
          },
        },
      );
      if (!ownsAttempt()) {
        connection.close();

        return;
      }

      this.#socket = connection;
      expiresAt = this.#session.now() + remaining;
      this.#scheduleReauthorization(connection, expiresAt, attempt);
    } catch (error) {
      if (!ownsAttempt()) {
        return;
      }

      const failure = asApiError(error);
      const unavailable =
        failure instanceof ApiError && (failure.status < 500 || failure.status === 501);
      reportDiagnostic({
        operation: "assistant-output.connect",
        outcome: unavailable ? "deferred" : "retry",
        error: failure,
        scope: { workspaceId: this.#session.scope.workspaceId },
      });
      if (unavailable) {
        this.#stop();

        return;
      }

      this.#reconnect(true);
    } finally {
      this.#connecting = false;
    }
  }

  #connectionId = "";

  #scheduleReauthorization(connection: Socket, expiresAt: number, attempt: number) {
    this.#reauthTimer?.();
    const remaining = expiresAt - this.#session.now();
    this.#reauthTimer = this.#session.schedule(
      () => {
        void this.#reauthorize(connection, attempt);
      },
      Math.max(1, remaining - policy.reauthorizeBeforeExpiryMs),
    );
  }

  async #reauthorize(connection: Socket, attempt: number) {
    if (
      this.#stopped ||
      this.#sequence !== attempt ||
      this.#socket !== connection ||
      !this.#session.isCurrent()
    ) {
      if (!this.#session.isCurrent()) {
        this.#stop();
      }

      return;
    }

    try {
      const lease = await this.#session.lease();
      if (!this.#session.isCurrent()) {
        this.#stop();

        return;
      }

      if (this.#sequence !== attempt || this.#socket !== connection) {
        return;
      }

      const remaining = Math.min(
        Date.parse(lease.expiresAt) - this.#session.now(),
        ASSISTANT_OUTPUT_LEASE_MS,
      );
      if (remaining <= 0) {
        this.#reconnect(true);

        return;
      }

      connection.send(
        JSON.stringify({
          type: "reauth",
          connectionId: this.#connectionId,
          ticket: lease.ticket,
        }),
      );
      this.#scheduleReauthorization(connection, this.#session.now() + remaining, attempt);
    } catch (error) {
      if (this.#sequence !== attempt || this.#socket !== connection) {
        return;
      }

      const failure = asApiError(error);
      const denied =
        failure instanceof ApiError && (failure.status < 500 || failure.status === 501);
      reportDiagnostic({
        operation: "assistant-output.reauthorize",
        outcome: denied ? "deferred" : "retry",
        error: failure,
        scope: { workspaceId: this.#session.scope.workspaceId },
      });
      if (denied) {
        this.#stop();
      } else {
        this.#reconnect(true);
      }
    }
  }

  #receive(data: unknown, connection: Socket) {
    if (
      typeof data !== "string" ||
      new TextEncoder().encode(data).byteLength > ASSISTANT_OUTPUT_POLICY.maxFrameBytes
    ) {
      throw new Error("Invalid assistant output frame size or type.");
    }

    let value: unknown;
    try {
      value = JSON.parse(data) as unknown;
    } catch {
      throw new Error("Invalid assistant output frame JSON.");
    }

    const result = assistantOutputV2FrameSchema.safeParse(value);
    if (!result.success) {
      throw new Error("Invalid assistant output frame.");
    }

    const frame = result.data;
    this.#failures = 0;
    if (frame.type === "terminal") {
      // Keep only current completed output/deduplication state. In-flight SQL
      // refreshes retain their identity until settlement, even across new turns.
      for (const [turnId, refresh] of this.#terminals) {
        if (turnId !== frame.turnId && !refresh.pending) {
          this.#terminals.delete(turnId);
        }
      }

      if (
        !this.#terminals.has(frame.turnId) &&
        this.#terminals.size >= policy.maxPendingTerminalRefreshes
      ) {
        reportDiagnostic({
          operation: "assistant-output.terminal-refresh",
          outcome: "deferred",
          scope: { workspaceId: this.#session.scope.workspaceId },
          details: { reason: "pending-refresh-limit", limit: policy.maxPendingTerminalRefreshes },
        });
        this.#reconnect(false);

        return;
      }

      for (const [turnId, output] of this.#outputs) {
        if (turnId !== frame.turnId && output.status !== "running") {
          this.#outputs.delete(turnId);
        }
      }

      const current = this.#outputs.get(frame.turnId);
      this.#outputs.set(frame.turnId, {
        streamId: current?.streamId ?? "",
        cursor: current?.cursor ?? 0,
        text: frame.status === "succeeded" ? (current?.text ?? null) : null,
        firstTextReceivedAt: current?.firstTextReceivedAt ?? null,
        status: frame.status,
      });
      this.#notify();
      if (this.#session.isCurrent() && !this.#terminals.has(frame.turnId)) {
        const refresh = { pending: true };
        this.#terminals.set(frame.turnId, refresh);
        void Promise.resolve()
          .then(() => {
            if (this.#session.isCurrent()) {
              return this.#session.onTerminal(frame.turnId, frame.status);
            }
          })
          .catch((error: unknown) => {
            this.#terminals.delete(frame.turnId);
            reportDiagnostic({
              operation: "assistant-output.terminal-refresh",
              outcome: "failed",
              error,
              scope: {
                workspaceId: this.#session.scope.workspaceId,
                turnId: frame.turnId,
                operationId: this.#session.scope.threadId,
              },
            });
            if (this.#session.isCurrent() && !this.#stopped) {
              this.#reconnect(true);
            }
          })
          .finally(() => {
            refresh.pending = false;
            if (!this.#outputs.has(frame.turnId)) {
              this.#terminals.delete(frame.turnId);
            }
          });
      }

      return;
    }

    const previous = this.#outputs.get(frame.turnId);
    if (frame.type === "reset") {
      if (frame.from !== 0 || frame.next < frame.from) {
        this.#requestReset(connection);

        return;
      }

      // A thread has one active turn. Older provisional output is owned by SQL now.
      for (const turnId of this.#outputs.keys()) {
        if (turnId !== frame.turnId) {
          this.#outputs.delete(turnId);
          if (!this.#terminals.get(turnId)?.pending) {
            this.#terminals.delete(turnId);
          }
        }
      }

      this.#outputs.set(frame.turnId, {
        streamId: frame.streamId,
        cursor: frame.next,
        text: frame.text || null,
        firstTextReceivedAt:
          previous?.firstTextReceivedAt ?? (frame.text.trim() ? performance.now() : null),
        status: "running",
      });
      this.#ack(connection, frame);
      this.#notify();

      return;
    }

    if (previous?.streamId !== frame.streamId) {
      this.#requestReset(connection);

      return;
    }

    if (frame.next <= previous.cursor) {
      this.#ack(connection, { ...frame, next: previous.cursor });

      return;
    }

    if (frame.from !== previous.cursor || frame.next <= frame.from) {
      this.#requestReset(connection);

      return;
    }

    const text = `${previous.text ?? ""}${frame.text}`;
    if (text.length > ASSISTANT_OUTPUT_POLICY.maxTextLength) {
      throw new Error("Assistant output exceeded the text limit.");
    }

    this.#outputs.set(frame.turnId, {
      streamId: frame.streamId,
      cursor: frame.next,
      text: text || null,
      firstTextReceivedAt: previous.firstTextReceivedAt ?? (text.trim() ? performance.now() : null),
      status: "running",
    });
    this.#ack(connection, frame);
    this.#notify();
  }

  #ack(
    connection: Socket,
    frame: Exclude<ReturnType<typeof assistantOutputV2FrameSchema.parse>, { type: "terminal" }>,
  ) {
    connection.send(
      JSON.stringify({
        type: "ack",
        connectionId: this.#connectionId,
        streamId: frame.streamId,
        turnId: frame.turnId,
        next: frame.next,
      }),
    );
  }

  #requestReset(connection: Socket) {
    connection.send(JSON.stringify({ type: "resume", connectionId: this.#connectionId }));
  }

  #reconnect(failed: boolean) {
    if (this.#stopped) {
      return;
    }

    this.#sequence++;
    this.#reconnectTimer?.();
    this.#reconnectTimer = null;
    this.#socket?.close();
    this.#socket = null;
    this.#opened = false;
    this.#session.onConnectionChange?.(false);
    this.#reauthTimer?.();
    this.#reauthTimer = null;
    if (failed) {
      this.#failures++;
    }

    if (
      this.#connections >= policy.maxConnections ||
      this.#failures >= policy.maxConsecutiveFailures
    ) {
      this.#notify();
      this.#stop();

      return;
    }

    const delay = Math.min(
      policy.reconnectDelayMs * 2 ** Math.max(0, this.#failures - 1),
      policy.maxReconnectDelayMs,
    );
    this.#reconnectTimer = this.#session.schedule(() => {
      this.#reconnectTimer = null;
      this.#ensureConnection();
    }, delay);
    this.#notify();
  }

  #stop() {
    if (this.#stopped) {
      return;
    }

    this.#stopped = true;
    this.#sequence++;
    this.#reconnectTimer?.();
    this.#reauthTimer?.();
    this.#socket?.close();
    this.#socket = null;
    this.#opened = false;
    this.#reconnectTimer = null;
    this.#reauthTimer = null;
    this.#session.onConnectionChange?.(false);
    this.#outputs.clear();
    this.#terminals.clear();
    this.#notify();
  }

  dispose() {
    this.#stop();
  }
}

type RuntimeOwners = Map<string, AssistantOutputOwner>;

const runtimeOwners = new WeakMap<QueryRuntime, RuntimeOwners>();

function ownerKey(scope: AssistantOutputThreadScope) {
  return `${scope.workspaceId}:${scope.threadId}`;
}

export function assistantOutputOwner(session: AssistantOutputOwnerSession): AssistantOutputOwner {
  let owners = runtimeOwners.get(session.runtime);
  if (!owners) {
    owners = new Map();
    runtimeOwners.set(session.runtime, owners);
  }

  const key = ownerKey(session.scope);
  const existing = owners.get(key);
  if (existing) {
    return existing;
  }

  const owner = new AssistantOutputOwner(session, () => {
    for (const [otherKey, otherOwner] of owners) {
      if (otherKey !== key) {
        otherOwner.dispose();
        owners.delete(otherKey);
      }
    }

    owners.set(key, owner);
  });
  owners.set(key, owner);

  return owner;
}

/** Called at the shared actor/workspace generation boundary, even with no mounted panel. */
export function disposeAssistantOutputRuntime(runtime: QueryRuntime) {
  const owners = runtimeOwners.get(runtime);
  runtimeOwners.delete(runtime);
  for (const owner of owners?.values() ?? []) {
    owner.dispose();
  }
}

export function isAssistantOutputConnected(
  runtime: QueryRuntime,
  scope: AssistantOutputThreadScope,
) {
  return runtimeOwners.get(runtime)?.get(ownerKey(scope))?.healthy() ?? false;
}
