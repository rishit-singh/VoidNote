"use client";

import {
  ASSISTANT_OUTPUT_LEASE_MS,
  ASSISTANT_OUTPUT_POLICY,
  ASSISTANT_OUTPUT_PROTOCOL_V2,
  assistantOutputV2FrameSchema,
  type AssistantOutputThreadScope,
} from "@/contracts/assistant";
import { asApiError, ApiError } from "@/lib/api-error";
import type { QueryRuntime } from "@/lib/query-runtime";
import { reportDiagnostic } from "@/telemetry/diagnostics";

type SocketHandlers = {
  open: () => void;
  message: (data: unknown) => void;
  error: () => void;
  close: () => void;
};

type Socket = { send: (data: string) => void; close: () => void };
type Lease = { ticket: string; expiresAt: string };
type TurnOutput = {
  streamId: string;
  cursor: number;
  text: string | null;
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
  disconnectGraceMs: 3_000,
} as const;

export class AssistantOutputOwner {
  #session: AssistantOutputOwnerSession;
  #listeners = new Set<() => void>();
  #outputs = new Map<string, TurnOutput>();
  #socket: Socket | null = null;
  #sequence = 0;
  #connections = 0;
  #failures = 0;
  #reconnectTimer: (() => void) | null = null;
  #reauthTimer: (() => void) | null = null;
  #releaseTimer: (() => void) | null = null;
  #stopped = false;
  #connecting = false;

  constructor(session: AssistantOutputOwnerSession) {
    this.#session = session;
  }

  subscribe = (listener: () => void) => {
    if (this.#stopped) {
      this.#stopped = false;
      this.#connections = 0;
      this.#failures = 0;
      this.#outputs.clear();
    }
    this.#listeners.add(listener);
    this.#releaseTimer?.();
    this.#releaseTimer = null;
    this.#ensureConnection();
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) {
        this.#releaseTimer = this.#session.schedule(() => this.#stop(), policy.disconnectGraceMs);
      }
    };
  };

  text(turnId: string | undefined): string | null {
    return turnId ? (this.#outputs.get(turnId)?.text ?? null) : null;
  }

  healthy(): boolean {
    return !this.#stopped && this.#socket !== null && this.#session.isCurrent();
  }

  #notify() {
    for (const listener of this.#listeners) {
      listener();
    }
  }

  #ensureConnection() {
    if (this.#stopped || this.#connecting || this.#socket || this.#listeners.size === 0) {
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
    const ownsAttempt = () =>
      !this.#stopped && this.#session.isCurrent() && this.#sequence === attempt;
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
      let connection!: Socket;
      connection = this.#session.connect(url.href, [ASSISTANT_OUTPUT_PROTOCOL_V2, lease.ticket], {
        open: () => {
          if (ownsAttempt()) {
            connection.send(JSON.stringify({ type: "resume", connectionId: this.#connectionId }));
          }
        },
        message: (data) => {
          if (ownsAttempt()) {
            this.#receive(data, connection);
          }
        },
        error: () => {
          if (ownsAttempt()) this.#reconnect(true);
        },
        close: () => {
          if (ownsAttempt()) this.#reconnect(this.#session.now() < expiresAt);
        },
      });
      if (!ownsAttempt()) {
        connection.close();
        return;
      }
      this.#socket = connection;
      this.#failures = 0;
      expiresAt = this.#session.now() + remaining;
      this.#scheduleReauthorization(connection, expiresAt, attempt);
      this.#session.onConnectionChange?.(true);
      this.#notify();
    } catch (error) {
      if (!ownsAttempt()) return;
      const failure = asApiError(error);
      if (failure instanceof ApiError && (failure.status < 500 || failure.status === 501)) {
        this.#stop();
        return;
      }
      this.#reconnect(true);
    } finally {
      this.#connecting = false;
    }
  }

  #connectionId = "";

  async #scheduleReauthorization(connection: Socket, expiresAt: number, attempt: number) {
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
      return;
    }
    try {
      const lease = await this.#session.lease();
      if (this.#sequence !== attempt || this.#socket !== connection) return;
      connection.send(
        JSON.stringify({
          type: "reauth",
          connectionId: this.#connectionId,
          ticket: lease.ticket,
        }),
      );
      const remaining = Math.min(
        Date.parse(lease.expiresAt) - this.#session.now(),
        ASSISTANT_OUTPUT_LEASE_MS,
      );
      if (remaining <= 0) {
        this.#reconnect(true);
        return;
      }
      this.#scheduleReauthorization(connection, this.#session.now() + remaining, attempt);
    } catch {
      this.#reconnect(true);
    }
  }

  #receive(data: unknown, connection: Socket) {
    if (
      typeof data !== "string" ||
      new TextEncoder().encode(data).byteLength > ASSISTANT_OUTPUT_POLICY.maxFrameBytes
    ) {
      this.#stop();
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(data) as unknown;
    } catch {
      this.#stop();
      return;
    }
    const result = assistantOutputV2FrameSchema.safeParse(value);
    if (!result.success) {
      this.#stop();
      return;
    }
    const frame = result.data;
    if (frame.type === "terminal") {
      const current = this.#outputs.get(frame.turnId);
      this.#outputs.set(frame.turnId, {
        streamId: current?.streamId ?? "",
        cursor: current?.cursor ?? 0,
        text: frame.status === "succeeded" ? (current?.text ?? null) : null,
        status: frame.status,
      });
      this.#notify();
      if (this.#session.isCurrent()) {
        void Promise.resolve(this.#session.onTerminal(frame.turnId, frame.status)).catch(
          (error: unknown) => {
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
          },
        );
      }
      return;
    }

    const previous = this.#outputs.get(frame.turnId);
    if (frame.type === "reset") {
      if (frame.from !== 0 || frame.next < frame.from) {
        this.#requestReset(connection);
        return;
      }
      this.#outputs.set(frame.turnId, {
        streamId: frame.streamId,
        cursor: frame.next,
        text: frame.text || null,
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
      this.#ack(connection, frame);
      return;
    }
    if (frame.from !== previous.cursor || frame.next <= frame.from) {
      this.#requestReset(connection);
      return;
    }

    const text = `${previous.text ?? ""}${frame.text}`.slice(
      0,
      ASSISTANT_OUTPUT_POLICY.maxTextLength,
    );
    this.#outputs.set(frame.turnId, {
      streamId: frame.streamId,
      cursor: frame.next,
      text: text || null,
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
    if (this.#stopped) return;
    this.#sequence++;
    this.#socket?.close();
    this.#socket = null;
    this.#session.onConnectionChange?.(false);
    this.#reauthTimer?.();
    this.#reauthTimer = null;
    if (failed) this.#failures++;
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
    if (this.#stopped) return;
    this.#stopped = true;
    this.#sequence++;
    this.#reconnectTimer?.();
    this.#reauthTimer?.();
    this.#releaseTimer?.();
    this.#socket?.close();
    this.#socket = null;
    this.#session.onConnectionChange?.(false);
    this.#outputs.clear();
    this.#notify();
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
  const owner = new AssistantOutputOwner(session);
  owners.set(key, owner);
  return owner;
}

export function isAssistantOutputConnected(
  runtime: QueryRuntime,
  scope: AssistantOutputThreadScope,
) {
  return runtimeOwners.get(runtime)?.get(ownerKey(scope))?.healthy() ?? false;
}
