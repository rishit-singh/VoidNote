import type { Streams } from "agents/streams";
import { z } from "zod";

import {
  ASSISTANT_OUTPUT_LEASE_MS,
  ASSISTANT_OUTPUT_POLICY,
  assistantOutputAckSchema,
  type AssistantOutputFrame,
  assistantOutputFrameSchema,
  type AssistantOutputScope,
  assistantOutputScopeSchema,
  type AssistantOutputThread,
  type AssistantOutputThreadScope,
  assistantOutputThreadScopeSchema,
  type AssistantOutputV2Frame,
  assistantOutputV2FrameSchema,
} from "../../contracts/assistant/output";
import { WorkspaceError } from "../../contracts/workspace";
import { reportDiagnostic } from "../../telemetry/diagnostics";
import type { AssistantExecution } from "./services/ports";

const mintSchema = assistantOutputScopeSchema.extend({ actorId: z.string().min(1).max(256) });

const openSchema = assistantOutputScopeSchema.extend({
  ticket: z.string().regex(/^[a-f0-9]{64}$/),
});

const maxTextLength = 64_000;

const maxReplaySegments = 4_096;

const maxReplayBytes = 8 * 1024 * 1024;

const maxLeases = 64;

const maxReaders = 8;

const batchIntervalMs = 250;

const idleAuthorizationMs = 5_000;

// This stop-and-wait transport retains one frame identity, not a window of
// ranges. Widening the policy requires a different ACK ledger.
const maxUnacknowledgedRanges: 1 = ASSISTANT_OUTPUT_POLICY.maxUnacknowledgedRanges;

type Lease = AssistantOutputScope & {
  actorId: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};

type OutputHost = {
  execution(scope: AssistantOutputScope): Promise<AssistantExecution>;
  text(scope: AssistantOutputScope, signal: AbortSignal): Promise<string | null>;
};

type NativeOutputHost = {
  streams: Streams;
  inspect(): Promise<{ requestId?: string | null; messageId?: string | null } | null>;
  streamInfo(requestId: string): { id: string } | null;
  flush(): void;
  message(id: string): Promise<{
    role: string;
    parts: readonly { type: string; text?: string }[];
  } | null>;
};

type OutputRange = {
  streamId: string;
  from: number;
  next: number;
  text: string;
  lastTextId: string | undefined;
  reset: boolean;
};

type ThreadOutputHost = {
  thread(scope: AssistantOutputThreadScope & { actorId: string }): Promise<AssistantOutputThread>;
  range(
    turnId: string,
    from: number,
    lastTextId: string | undefined,
    signal: AbortSignal,
  ): Promise<OutputRange | null>;
};

/** Think 0.24 / agents chat stores a string body or an array of string bodies
 * per durable segment. Decode only UI text; never forward the native protocol.
 * Reads stop at the captured durable cursor, with bounded work and output.
 */
export async function readAssistantOutputText(
  host: NativeOutputHost,
  signal: AbortSignal,
): Promise<string | null> {
  const persisted = async (messageId: string) => {
    const message = await host.message(messageId);

    return message?.role === "assistant"
      ? message.parts
          .filter((part) => part.type === "text")
          .map((part) => part.text ?? "")
          .join("\n")
          .slice(0, maxTextLength)
      : null;
  };

  const submission = await host.inspect();

  if (submission?.messageId) {
    return persisted(submission.messageId);
  }

  if (!submission?.requestId || signal.aborted) {
    return null;
  }

  host.flush();
  const info = host.streamInfo(submission.requestId);

  if (!info) {
    return null;
  }

  const status = await host.streams.status(info.id);

  if (!status?.cursor) {
    return null;
  }

  if (status.cursor > maxReplaySegments) {
    throw new Error("Assistant output replay exceeds limit.");
  }

  let text = "";

  let bytes = 0;

  let lastTextId: string | undefined;

  try {
    for await (const batch of host.streams.readBatches(info.id, { batchSize: 32, signal })) {
      for (const segment of batch) {
        if (segment.seq >= status.cursor) {
          break;
        }

        const bodies = Array.isArray(segment.chunk) ? segment.chunk : [segment.chunk];

        for (const body of bodies) {
          if (typeof body !== "string") {
            throw new Error("Unsupported native output segment.");
          }

          bytes += new TextEncoder().encode(body).byteLength;

          if (bytes > maxReplayBytes) {
            throw new Error("Assistant output replay exceeds limit.");
          }

          const chunk: unknown = JSON.parse(body);

          if (
            typeof chunk !== "object" ||
            chunk === null ||
            !("type" in chunk) ||
            chunk.type !== "text-delta" ||
            !("delta" in chunk) ||
            typeof chunk.delta !== "string" ||
            !("id" in chunk) ||
            typeof chunk.id !== "string"
          ) {
            continue;
          }

          if (lastTextId !== undefined && lastTextId !== chunk.id) {
            text += "\n";
          }

          lastTextId = chunk.id;
          text = (text + chunk.delta).slice(0, maxTextLength);

          if (text.length === maxTextLength) {
            return text;
          }
        }
      }

      if ((batch.at(-1)?.seq ?? -1) >= status.cursor - 1) {
        break;
      }
    }
  } catch (error) {
    // Native cutover atomically deletes the stream and saves its exact message.
    const current = await host.inspect();

    if (current?.messageId && !signal.aborted) {
      return persisted(current.messageId);
    }

    throw error;
  }

  const current = await host.inspect();

  return current?.messageId ? persisted(current.messageId) : text;
}

/** Reads a captured native segment range. `seq` is the native stream cursor,
 * not a packed-body or websocket message number.
 */
export async function readAssistantOutputRange(
  host: NativeOutputHost,
  turnId: string,
  from: number,
  initialTextId: string | undefined,
  signal: AbortSignal,
): Promise<OutputRange | null> {
  const persisted = async (messageId: string): Promise<OutputRange> => {
    const message = await host.message(messageId);

    const text =
      message?.role === "assistant"
        ? message.parts
            .filter((part) => part.type === "text")
            .map((part) => part.text ?? "")
            .join("\n")
            .slice(0, ASSISTANT_OUTPUT_POLICY.maxTextLength)
        : "";

    return {
      streamId: `persisted:${turnId}:${messageId}`,
      from: 0,
      next: 0,
      text,
      lastTextId: undefined,
      reset: true,
    };
  };

  const submission = await host.inspect();

  if (submission?.messageId) {
    return persisted(submission.messageId);
  }

  if (!submission?.requestId || signal.aborted) {
    return null;
  }

  host.flush();
  const info = host.streamInfo(submission.requestId);

  if (!info) {
    return null;
  }

  const status = await host.streams.status(info.id);

  if (!status) {
    const current = await host.inspect();

    return current?.messageId && !signal.aborted ? persisted(current.messageId) : null;
  }

  if (status.cursor > ASSISTANT_OUTPUT_POLICY.maxReplaySegments || from > status.cursor) {
    throw new Error("Assistant output replay exceeds its segment limit.");
  }

  if (from === status.cursor) {
    return {
      streamId: info.id,
      from,
      next: from,
      text: "",
      lastTextId: initialTextId,
      reset: from === 0,
    };
  }

  let next = from;

  let bytes = 0;

  let text = "";

  let lastTextId = initialTextId;

  try {
    for await (const batch of host.streams.readBatches(info.id, {
      from,
      batchSize: 32,
      signal,
    })) {
      for (const segment of batch) {
        if (segment.seq >= status.cursor) {
          break;
        }

        if (segment.seq !== next) {
          throw new Error("Assistant native output range contains a gap.");
        }

        next = segment.seq + 1;
        const bodies = Array.isArray(segment.chunk) ? segment.chunk : [segment.chunk];

        for (const body of bodies) {
          if (typeof body !== "string") {
            throw new Error("Unsupported native output segment.");
          }

          bytes += new TextEncoder().encode(body).byteLength;

          if (bytes > ASSISTANT_OUTPUT_POLICY.maxReplayBytes) {
            throw new Error("Assistant output range exceeds its byte limit.");
          }

          const chunk: unknown = JSON.parse(body);

          if (
            typeof chunk !== "object" ||
            chunk === null ||
            !("type" in chunk) ||
            chunk.type !== "text-delta" ||
            !("delta" in chunk) ||
            typeof chunk.delta !== "string" ||
            !("id" in chunk) ||
            typeof chunk.id !== "string"
          ) {
            continue;
          }

          if (lastTextId !== undefined && lastTextId !== chunk.id) {
            text += "\n";
          }

          lastTextId = chunk.id;
          text = (text + chunk.delta).slice(0, ASSISTANT_OUTPUT_POLICY.maxTextLength);
        }
      }

      if (next >= status.cursor) {
        break;
      }
    }
  } catch (error) {
    const current = await host.inspect();

    if (current?.messageId && !signal.aborted) {
      return persisted(current.messageId);
    }

    throw error;
  }

  if (next !== status.cursor) {
    const current = await host.inspect();

    if (current?.messageId && !signal.aborted) {
      return persisted(current.messageId);
    }

    throw new Error("Assistant native output range ended before its captured cursor.");
  }

  return {
    streamId: info.id,
    from,
    next,
    text,
    lastTextId,
    reset: from === 0,
  };
}

async function ticketHash(ticket: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ticket));

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Ephemeral, bounded capabilities. Eviction invalidates outstanding leases;
 * reconnect must obtain a fresh ticket through authenticated HTTP. Raw tickets
 * are never retained. No timers, observers or credentials survive expiry.
 */
export class AssistantOutput {
  #leases = new Map<string, Lease>();
  #readers = new Set<() => void>();

  private readonly host: OutputHost;

  constructor(host: OutputHost) {
    this.host = host;
  }

  async createLease(input: AssistantOutputScope & { actorId: string }) {
    const scope = mintSchema.parse(input);

    await this.#authorize(scope);

    if (this.#leases.size >= maxLeases) {
      throw new Error("Too many assistant output leases.");
    }

    const ticket = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");

    const hash = await ticketHash(ticket);

    // Recheck after the asynchronous digest so concurrent mints remain bounded.
    if (this.#leases.size >= maxLeases) {
      throw new Error("Too many assistant output leases.");
    }

    const expiresAt = Date.now() + ASSISTANT_OUTPUT_LEASE_MS;

    const timer = setTimeout(() => this.#leases.delete(hash), ASSISTANT_OUTPUT_LEASE_MS);

    this.#leases.set(hash, { ...scope, expiresAt, timer });

    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  async open(
    input: AssistantOutputScope & { ticket: string },
  ): Promise<ReadableStream<Uint8Array>> {
    const scope = openSchema.parse(input);

    const hash = await ticketHash(scope.ticket);

    const lease = this.#leases.get(hash);

    // Consume before any await. Concurrent opens cannot reuse this capability.
    this.#leases.delete(hash);

    if (lease) {
      clearTimeout(lease.timer);
    }

    if (
      !lease ||
      lease.expiresAt <= Date.now() ||
      lease.workspaceId !== scope.workspaceId ||
      lease.threadId !== scope.threadId ||
      lease.turnId !== scope.turnId
    ) {
      throw new Error("Assistant output ticket is unavailable.");
    }

    await this.#authorize(lease);

    if (lease.expiresAt <= Date.now() || this.#readers.size >= maxReaders) {
      throw new Error("Assistant output lease is unavailable.");
    }

    const abort = new AbortController();

    let controller: ReadableStreamDefaultController<Uint8Array>;

    let closed = false;

    let running = false;

    let dirty = false;

    let lastBatchAt = 0;

    let previousText: string | null = null;

    let timer: ReturnType<typeof setTimeout> | undefined;

    let deadline: ReturnType<typeof setTimeout> | undefined;

    const close = () => {
      if (closed) {
        return;
      }

      closed = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      this.#readers.delete(wake);
      abort.abort();
      controller.close();
    };

    const enqueue = (frame: AssistantOutputFrame) => {
      controller.enqueue(
        new TextEncoder().encode(`${JSON.stringify(assistantOutputFrameSchema.parse(frame))}\n`),
      );
    };

    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void pump(), delay);
    };

    const wake = () => {
      if (closed) {
        return;
      }

      dirty = true;

      if (!running) {
        schedule(Math.max(0, lastBatchAt + batchIntervalMs - Date.now()));
      }
    };

    const pump = async () => {
      if (closed || running) {
        return;
      }

      if (Date.now() >= lease.expiresAt) {
        return close();
      }

      // Never accumulate snapshots for a stalled reader; the next pull replays
      // the latest replacement, while the independent deadline still closes it.
      if ((controller.desiredSize ?? 0) <= 0) {
        return;
      }

      running = true;
      dirty = false;

      try {
        const text = await this.host.text(lease, abort.signal);

        const execution = await this.#authorize(lease);

        // Authorization is immediately before this batch, including after
        // native replay/cutover awaits. Failed SQL publication drops provisional
        // text; only SQL terminal status can declare success.
        if (closed || Date.now() >= lease.expiresAt) {
          return close();
        }

        const status = execution.turn.status;

        const terminal =
          status === "succeeded" ||
          status === "failed" ||
          status === "cancelled" ||
          status === "interrupted";

        if ((!terminal || status === "succeeded") && text !== null && text !== previousText) {
          enqueue({ type: "snapshot", turnId: lease.turnId, text });
          previousText = text;
        }

        if (terminal) {
          enqueue({ type: "terminal", turnId: lease.turnId, status });
          close();
        }
      } catch (error) {
        // Revocation, unavailable authorization and unsupported native formats
        // fail closed, without publishing an invented SQL status.
        const expected =
          abort.signal.aborted ||
          (error instanceof WorkspaceError &&
            ["forbidden", "not_found", "conflict"].includes(error.code));

        reportDiagnostic({
          operation: "assistant.output.stream",
          outcome: expected ? "skipped" : "failed",
          error,
          scope: { workspaceId: lease.workspaceId, turnId: lease.turnId },
          details: expected
            ? { reason: abort.signal.aborted ? "stream_closed" : "authorization_changed" }
            : { stage: "snapshot" },
        });
        close();
      } finally {
        running = false;
        lastBatchAt = Date.now();

        if (!closed) {
          schedule(dirty ? batchIntervalMs : idleAuthorizationMs);
        }
      }
    };

    return new ReadableStream<Uint8Array>({
      start: (streamController) => {
        controller = streamController;
        this.#readers.add(wake);
        deadline = setTimeout(close, Math.max(0, lease.expiresAt - Date.now()));
        wake();
      },
      pull: wake,
      cancel: () => {
        // The stream has already been cancelled; cleanup must not close twice.
        closed = true;
        clearTimeout(timer);
        clearTimeout(deadline);
        this.#readers.delete(wake);
        abort.abort();
      },
    });
  }

  wake(): void {
    for (const wake of this.#readers) {
      wake();
    }
  }

  async #authorize(scope: AssistantOutputScope & { actorId: string }) {
    const execution = await this.host.execution(scope);

    if (
      execution.principal.id !== scope.actorId ||
      execution.thread.id !== scope.threadId ||
      execution.turn.threadId !== scope.threadId ||
      execution.turn.id !== scope.turnId
    ) {
      throw new Error("Assistant output is no longer authorized.");
    }

    return execution;
  }
}

type ThreadLease = AssistantOutputThreadScope & {
  actorId: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};

type ThreadReader = {
  scope: AssistantOutputThreadScope & { actorId: string };
  connectionId: string;
  expiresAt: number;
  controller: ReadableStreamDefaultController<Uint8Array>;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout> | undefined;
  expiryTimer?: ReturnType<typeof setTimeout>;
  running: boolean;
  closed: boolean;
  acknowledged: number;
  waitingForAck: boolean;
  dirty: boolean;
  lastBatchAt: number;
  turnId: string | null;
  streamId: string | null;
  cursor: number;
  lastTextId: string | undefined;
  lastFrame: AssistantOutputV2Frame | null;
  terminalTurnId: string | null;
  resetRequested: boolean;
  resetAwaitingProgress: boolean;
  wake?: (changed?: boolean) => void;
};

const threadLeaseSchema = assistantOutputThreadScopeSchema.extend({
  actorId: z.string().min(1).max(256),
});

const threadOpenSchema = assistantOutputThreadScopeSchema.extend({
  ticket: z.string().regex(/^[a-f0-9]{64}$/),
  connectionId: z.string().regex(/^[a-f0-9]{32}$/),
});

/** Thread-scoped v2 output. It retains only bounded in-memory capabilities and
 * native cursors; SQL remains the authority for turn status and publication.
 */
export class AssistantThreadOutput {
  #leases = new Map<string, ThreadLease>();
  #readers = new Map<string, ThreadReader>();
  #host: ThreadOutputHost;

  constructor(host: ThreadOutputHost) {
    this.#host = host;
  }

  async createLease(input: AssistantOutputThreadScope & { actorId: string }) {
    const scope = threadLeaseSchema.parse(input);

    await this.#authorizedThread(scope);

    if (this.#leases.size >= maxLeases) {
      throw new Error("Too many assistant output leases.");
    }

    const ticket = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");

    const hash = await ticketHash(ticket);

    if (this.#leases.size >= maxLeases) {
      throw new Error("Too many assistant output leases.");
    }

    const expiresAt = Date.now() + ASSISTANT_OUTPUT_LEASE_MS;

    const timer = setTimeout(() => this.#leases.delete(hash), ASSISTANT_OUTPUT_LEASE_MS);

    this.#leases.set(hash, { ...scope, expiresAt, timer });

    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  async open(input: AssistantOutputThreadScope & { ticket: string; connectionId: string }) {
    const scope = threadOpenSchema.parse(input);

    const hash = await ticketHash(scope.ticket);

    const lease = this.#leases.get(hash);

    this.#leases.delete(hash);

    if (lease) {
      clearTimeout(lease.timer);
    }

    if (
      !lease ||
      lease.expiresAt <= Date.now() ||
      lease.workspaceId !== scope.workspaceId ||
      lease.threadId !== scope.threadId
    ) {
      throw new Error("Assistant output ticket is unavailable.");
    }

    await this.#authorizedThread(lease);

    if (
      lease.expiresAt <= Date.now() ||
      this.#readers.size >= maxReaders ||
      this.#readers.has(scope.connectionId)
    ) {
      throw new Error("Assistant output reader limit reached.");
    }

    const reader: ThreadReader = {
      scope: { workspaceId: lease.workspaceId, threadId: lease.threadId, actorId: lease.actorId },
      connectionId: scope.connectionId,
      expiresAt: lease.expiresAt,
      controller: undefined as unknown as ReadableStreamDefaultController<Uint8Array>,
      abort: new AbortController(),
      running: false,
      closed: false,
      acknowledged: 0,
      timer: undefined,
      waitingForAck: false,
      dirty: false,
      lastBatchAt: 0,
      turnId: null,
      streamId: null,
      cursor: 0,
      lastTextId: undefined,
      lastFrame: null,
      terminalTurnId: null,
      resetRequested: false,
      resetAwaitingProgress: false,
    };

    this.#readers.set(reader.connectionId, reader);
    this.#armExpiry(reader);

    const wake = (changed = true) => {
      reader.dirty ||= changed;

      // Pull and applied ACK release backpressure; they do not mean that native
      // output changed. Producer wakes coalesce while a range is outstanding.
      // The independent idle timer still checks revocation with no ACK.
      if (!reader.closed && !reader.running && reader.dirty && !reader.waitingForAck) {
        clearTimeout(reader.timer);
        reader.timer = setTimeout(
          () => {
            reader.timer = undefined;
            void this.#pump(reader);
          },
          Math.max(0, reader.lastBatchAt + batchIntervalMs - Date.now()),
        );
      }
    };

    reader.wake = wake;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        reader.controller = controller;
        wake();
      },
      pull: () => wake(false),
      cancel: () => this.#close(reader, false),
    });

    return stream;
  }

  async reauthorize(input: {
    workspaceId: string;
    threadId: string;
    connectionId: string;
    ticket: string;
  }) {
    const request = z
      .object({
        ...assistantOutputThreadScopeSchema.shape,
        connectionId: z.string().regex(/^[a-f0-9]{32}$/),
        ticket: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .parse(input);

    const reader = this.#readers.get(request.connectionId);

    if (
      !reader ||
      reader.closed ||
      reader.scope.workspaceId !== request.workspaceId ||
      reader.scope.threadId !== request.threadId
    ) {
      throw new Error("Assistant output connection is unavailable.");
    }

    const hash = await ticketHash(request.ticket);

    const lease = this.#leases.get(hash);

    this.#leases.delete(hash);

    if (lease) {
      clearTimeout(lease.timer);
    }

    if (
      !lease ||
      lease.expiresAt <= Date.now() ||
      lease.actorId !== reader.scope.actorId ||
      lease.workspaceId !== reader.scope.workspaceId ||
      lease.threadId !== reader.scope.threadId
    ) {
      throw new Error("Assistant output reauthorization is unavailable.");
    }

    if (reader.expiresAt <= Date.now()) {
      this.#close(reader);
      throw new Error("Assistant output connection has expired.");
    }

    await this.#authorizedThread(reader.scope);

    if (reader.closed || reader.expiresAt <= Date.now() || lease.expiresAt <= Date.now()) {
      this.#close(reader);
      throw new Error("Assistant output connection has expired.");
    }

    reader.expiresAt = lease.expiresAt;
    this.#armExpiry(reader);

    return true;
  }

  acknowledge(input: unknown): Promise<boolean> {
    const ack = assistantOutputAckSchema.parse(input);

    const reader = this.#readers.get(ack.connectionId);

    if (!reader || reader.closed) {
      return Promise.resolve(false);
    }

    const frame = reader.lastFrame;

    if (
      !frame ||
      frame.type === "terminal" ||
      frame.streamId !== ack.streamId ||
      frame.turnId !== ack.turnId ||
      frame.next !== ack.next
    ) {
      // Fully duplicated ACKs are harmless; partial or future ACKs cannot move
      // the native cursor.
      if (
        ack.streamId === reader.streamId &&
        ack.turnId === reader.turnId &&
        ack.next <= reader.acknowledged
      ) {
        return Promise.resolve(true);
      }

      throw new Error("Assistant output acknowledgement is out of sequence.");
    }

    if (!reader.waitingForAck) {
      return Promise.resolve(true);
    }

    reader.resetAwaitingProgress = false;
    reader.acknowledged = ack.next;
    reader.waitingForAck = false;
    reader.wake?.(false);

    return Promise.resolve(true);
  }

  reset(connectionId: string) {
    const reader = this.#readers.get(connectionId);

    if (!reader || reader.closed) {
      return false;
    }

    if (reader.resetRequested) {
      return true;
    }

    // Resume is not an ACK. Never discard outstanding transport accounting to
    // enqueue a replacement behind bytes the observer has not applied. A fresh
    // connection can recover from zero after this bounded observer is closed.
    if (Number(reader.waitingForAck) >= maxUnacknowledgedRanges || reader.resetAwaitingProgress) {
      this.#close(reader);

      return false;
    }

    reader.resetRequested = true;
    reader.resetAwaitingProgress = true;
    reader.wake?.();

    return true;
  }

  wake(): void {
    for (const reader of this.#readers.values()) {
      reader.wake?.();
    }
  }

  async #authorizedThread(scope: AssistantOutputThreadScope & { actorId: string }) {
    const result = await this.#host.thread(scope);

    if (!result) {
      throw new WorkspaceError("not_found", "Conversation output is unavailable.");
    }

    if (
      result.threadId !== scope.threadId ||
      (result.turn && result.turn.threadId !== scope.threadId)
    ) {
      throw new Error("Assistant output scope changed.");
    }

    return result;
  }

  async #pump(reader: ThreadReader) {
    if (reader.closed || reader.running) {
      return;
    }

    if (reader.expiresAt <= Date.now()) {
      this.#close(reader);

      return;
    }

    reader.running = true;
    reader.lastBatchAt = Date.now();

    // Keep producer changes through ACK backpressure. Consume the wake before
    // awaiting authority so a newer admission/append during that await survives.
    if (!reader.waitingForAck) {
      reader.dirty = false;
    }

    try {
      if (reader.resetRequested) {
        reader.resetRequested = false;
        reader.turnId = null;
        reader.streamId = null;
        reader.cursor = 0;
        reader.lastTextId = undefined;
        reader.lastFrame = null;
        reader.acknowledged = 0;
        reader.waitingForAck = false;
        reader.terminalTurnId = null;
      }

      const current = await this.#authorizedThread(reader.scope);

      if (reader.closed || reader.expiresAt <= Date.now()) {
        this.#close(reader);

        return;
      }

      // A reset arriving during authorization invalidates this pump's view.
      // Only the next pump consumes that request and resets cursor/ACK together.
      if (reader.resetRequested) {
        return;
      }

      // ACK backpressure stops native reads, not live revocation checks.
      if (Number(reader.waitingForAck) >= maxUnacknowledgedRanges) {
        return;
      }

      const turn = current.turn;

      if (!turn) {
        return;
      }

      if (reader.turnId && reader.turnId !== turn.id) {
        reader.turnId = null;
        reader.streamId = null;
        reader.cursor = 0;
        reader.lastTextId = undefined;
        reader.lastFrame = null;
        reader.acknowledged = 0;
        reader.terminalTurnId = null;
      }

      if (!reader.turnId) {
        reader.turnId = turn.id;
        reader.cursor = 0;
        reader.streamId = null;
        reader.lastTextId = undefined;
        reader.terminalTurnId = null;
      }

      if (reader.terminalTurnId === turn.id) {
        return;
      }

      const range =
        turn.status === "failed" || turn.status === "cancelled" || turn.status === "interrupted"
          ? null
          : await this.#host.range(turn.id, reader.cursor, reader.lastTextId, reader.abort.signal);

      // Nothing will cross the delivery boundary. The pre-read authorization
      // already checked idle revocation, so do not issue a second SQL lookup
      // merely for an empty/native-unavailable wake. Before first text, leave
      // metadata-only segments at cursor zero so the first real reset includes
      // their exact native range without waiting behind an empty ACK.
      if (
        (turn.status === "queued" || turn.status === "running") &&
        (!range ||
          (!range.text &&
            (reader.lastFrame === null ||
              (range.next === reader.cursor && reader.streamId === range.streamId))))
      ) {
        return;
      }

      // Replay and native-message cutover await storage. Recheck live authority
      // at the delivery boundary; never publish a stale turn or revoked text.
      const latest = await this.#authorizedThread(reader.scope);

      if (reader.closed || reader.expiresAt <= Date.now()) {
        this.#close(reader);

        return;
      }

      // Native replay and its post-read authority check can both yield to a
      // reset. Their old result must never establish a new outstanding ACK.
      if (reader.resetRequested) {
        return;
      }

      if (latest.turn?.id !== turn.id) {
        reader.dirty = true;

        return;
      }

      const status = latest.turn.status;

      if (range && (status === "queued" || status === "running" || status === "succeeded")) {
        const streamChanged = reader.streamId !== range.streamId;

        const reset = range.reset || streamChanged || reader.lastFrame === null;

        const frame = assistantOutputV2FrameSchema.parse({
          type: reset ? "reset" : "delta",
          streamId: range.streamId,
          turnId: turn.id,
          from: reset ? 0 : reader.cursor,
          next: range.next,
          text: range.text,
        });

        if (range.next > reader.cursor || streamChanged || reader.lastFrame === null) {
          this.#send(reader, frame);
          reader.streamId = range.streamId;
          reader.cursor = range.next;
          reader.lastTextId = range.lastTextId;
          reader.waitingForAck = true;
          // A succeeded turn still owes its terminal frame after the observer
          // applies the final replacement. Live turns wait for producer wakes.
          reader.dirty ||= status === "succeeded";

          return;
        }
      }

      if (
        status === "succeeded" ||
        status === "failed" ||
        status === "cancelled" ||
        status === "interrupted"
      ) {
        const terminal: AssistantOutputV2Frame = {
          type: "terminal",
          turnId: turn.id,
          status,
        };

        this.#send(reader, terminal);
        reader.lastFrame = terminal;
        reader.terminalTurnId = turn.id;
        // Keep the socket open for the next turn; SQL terminal status never
        // means that the thread subscription itself has ended.
      }
    } catch (error) {
      const expected =
        reader.abort.signal.aborted ||
        (error instanceof WorkspaceError &&
          ["forbidden", "not_found", "conflict"].includes(error.code));

      reportDiagnostic({
        operation: "assistant.output.thread",
        outcome: expected ? "skipped" : "failed",
        error,
        scope: {
          workspaceId: reader.scope.workspaceId,
          operationId: reader.scope.threadId,
          ...(reader.turnId ? { turnId: reader.turnId } : {}),
        },
        details: { stage: "reauthorize_or_read" },
      });
      this.#close(reader);
    } finally {
      reader.running = false;

      if (!reader.closed && !reader.timer) {
        reader.timer = setTimeout(
          () => {
            reader.timer = undefined;
            void this.#pump(reader);
          },
          reader.dirty && !reader.waitingForAck
            ? Math.max(0, reader.lastBatchAt + batchIntervalMs - Date.now())
            : idleAuthorizationMs,
        );
      }
    }
  }

  #send(reader: ThreadReader, frame: AssistantOutputV2Frame) {
    const encoded = new TextEncoder().encode(
      `${JSON.stringify(assistantOutputV2FrameSchema.parse(frame))}\n`,
    );

    if (
      encoded.byteLength > ASSISTANT_OUTPUT_POLICY.maxFrameBytes ||
      encoded.byteLength > ASSISTANT_OUTPUT_POLICY.maxQueuedBytes ||
      (frame.type !== "terminal" && Number(reader.waitingForAck) >= maxUnacknowledgedRanges) ||
      (reader.controller.desiredSize ?? 0) <= 0
    ) {
      throw new Error("Assistant output observer is over its bounded frame queue.");
    }

    reader.controller.enqueue(encoded);

    if (frame.type !== "terminal") {
      reader.lastFrame = frame;
    }
  }

  #close(reader: ThreadReader, closeController = true) {
    if (reader.closed) {
      return;
    }

    reader.closed = true;
    clearTimeout(reader.timer);
    clearTimeout(reader.expiryTimer);
    this.#readers.delete(reader.connectionId);

    reader.abort.abort();

    if (closeController) {
      reader.controller.close();
    }
  }

  #armExpiry(reader: ThreadReader) {
    clearTimeout(reader.expiryTimer);
    reader.expiryTimer = setTimeout(
      () => this.#close(reader),
      Math.max(0, reader.expiresAt - Date.now()),
    );
  }
}
