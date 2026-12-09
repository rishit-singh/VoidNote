/// <reference lib="dom" />

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";

import { ApiError } from "../../src/lib/api-error";
import {
  configureQueryIdentity,
  createQueryRuntime,
  getQueryRuntime,
} from "../../src/lib/query-runtime";
import {
  assistantOutputOwner,
  disposeAssistantOutputRuntime,
  type AssistantOutputOwnerSession,
} from "../../src/queries/assistant-output";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
type Handlers = Parameters<AssistantOutputOwnerSession["connect"]>[2];

function fixture(overrides: Partial<AssistantOutputOwnerSession> = {}) {
  let now = Date.parse("2026-11-30T12:00:00Z");
  const runtime = overrides.runtime ?? createQueryRuntime();
  const scope = { workspaceId: randomUUID(), threadId: randomUUID() };
  const timers = new Set<{ at: number; callback: () => void }>();
  const state = { current: true, leases: 0 };
  const terminals: string[] = [];
  const sockets: Array<{
    handlers: Handlers;
    closed: boolean;
    sent: Array<Record<string, unknown>>;
    onSend?: () => void;
  }> = [];
  const session: AssistantOutputOwnerSession = {
    runtime,
    scope,
    origin: "https://voidnote.test",
    lease: () => {
      state.leases++;
      return Promise.resolve({
        ticket: state.leases.toString(16).padStart(64, "0"),
        expiresAt: new Date(now + 30_000).toISOString(),
      });
    },
    connect: (url, protocols, handlers) => {
      assert.deepEqual(Object.fromEntries(new URL(url).searchParams), scope);
      assert.equal(protocols[0], "voidnote-output-v2");
      const socket: (typeof sockets)[number] = { handlers, closed: false, sent: [] };
      sockets.push(socket);
      return {
        send: (data) => {
          socket.onSend?.();
          socket.sent.push(JSON.parse(data) as Record<string, unknown>);
        },
        close: () => {
          socket.closed = true;
        },
      };
    },
    schedule: (callback, milliseconds) => {
      const timer = { callback, at: now + milliseconds };
      timers.add(timer);
      return () => {
        timers.delete(timer);
      };
    },
    now: () => now,
    isCurrent: () => state.current,
    onTerminal: (turnId) => {
      terminals.push(turnId);
    },
    ...overrides,
  };
  const owner = assistantOutputOwner(session);
  return {
    owner,
    runtime,
    session,
    state,
    sockets,
    terminals,
    timers,
    async open() {
      await flush();
      sockets.at(-1)!.handlers.open();
    },
    frame(value: unknown, socket = sockets.at(-1)!) {
      socket.handlers.message(JSON.stringify(value));
    },
    async advance(milliseconds: number) {
      now += milliseconds;
      for (const timer of [...timers]) {
        if (timer.at <= now && timers.delete(timer)) timer.callback();
      }
      await flush();
    },
    close() {
      disposeAssistantOutputRuntime(runtime);
      runtime.queryClient.clear();
    },
  };
}

void it("first text timing ignores whitespace and survives deltas, reset and terminal handoff", async () => {
  const f = fixture();
  try {
    f.owner.subscribe(() => {});
    await f.open();
    const turnId = randomUUID();
    const base = { turnId, streamId: "native" };
    f.frame({ ...base, type: "reset", from: 0, next: 1, text: " " });
    assert.equal(f.owner.firstTextReceivedAt(turnId), null, "whitespace is not first useful text");
    const before = performance.now();
    f.frame({ ...base, type: "delta", from: 1, next: 2, text: "First" });
    const received = f.owner.firstTextReceivedAt(turnId);
    assert.ok(received !== null && received >= before && received <= performance.now());
    f.frame({ ...base, type: "delta", from: 2, next: 3, text: " second" });
    f.frame({ ...base, type: "delta", from: 2, next: 3, text: " second" });
    f.frame({ ...base, type: "reset", from: 0, next: 3, text: "First second" });
    assert.equal(f.owner.text(turnId), "First second");
    assert.equal(f.owner.firstTextReceivedAt(turnId), received);
    f.frame({ type: "terminal", turnId, status: "succeeded" });
    assert.equal(f.owner.text(turnId), "First second");
    assert.equal(f.owner.firstTextReceivedAt(turnId), received);
    const nextTurnId = randomUUID();
    f.frame({ ...base, turnId: nextTurnId, type: "reset", from: 0, next: 1, text: "" });
    assert.equal(f.owner.firstTextReceivedAt(turnId), null);
    assert.equal(f.owner.firstTextReceivedAt(nextTurnId), null);
    f.state.current = false;
    assert.equal(f.owner.text(nextTurnId), null);
    assert.equal(f.owner.firstTextReceivedAt(nextTurnId), null);
  } finally {
    f.close();
  }
});

void it("one thread socket survives turns, panel remounts and in-place reauthorization", async () => {
  const f = fixture();
  try {
    const unsubscribe = f.owner.subscribe(() => {});
    assert.equal(f.owner.healthy(), false);
    await f.open();
    assert.equal(f.owner.healthy(), true);
    const first = randomUUID();
    f.frame({ type: "reset", streamId: "first", turnId: first, from: 0, next: 3, text: "Hello" });
    unsubscribe();
    await f.advance(10_000);
    const remounted = assistantOutputOwner(f.session);
    assert.equal(remounted, f.owner);
    const unmount = remounted.subscribe(() => {});
    assert.equal(remounted.text(first), "Hello");
    f.frame({ type: "terminal", turnId: first, status: "succeeded" });
    f.frame({ type: "terminal", turnId: first, status: "succeeded" });
    await flush();
    assert.deepEqual(f.terminals, [first]);
    assert.equal(remounted.text(first), "Hello");
    const second = randomUUID();
    f.frame({ type: "reset", streamId: "second", turnId: second, from: 0, next: 8, text: "Next" });
    assert.equal(remounted.text(second), "Next");
    assert.equal(remounted.text(first), null);
    await f.advance(12_000);
    assert.equal(f.state.leases, 2);
    assert.equal(f.sockets.length, 1);
    assert.equal(f.sockets[0]!.closed, false);
    assert.equal(f.sockets[0]!.sent.at(-1)?.type, "reauth");
    assert.equal(f.sockets[0]!.sent.at(-1)?.connectionId, f.sockets[0]!.sent[0]?.connectionId);
    unmount();
  } finally {
    f.close();
  }
});

void it("query identity replacement disposes the old socket and timers without a transport event", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
  let identity = { userId: randomUUID(), workspaceId: randomUUID(), epoch: 1 };
  configureQueryIdentity(() => identity);
  const previous = getQueryRuntime();
  const f = fixture({ runtime: previous, isCurrent: () => getQueryRuntime() === previous });
  try {
    f.owner.subscribe(() => {});
    await f.open();
    const turnId = randomUUID();
    f.frame({ type: "reset", streamId: "private", turnId, from: 0, next: 1, text: "Old scope" });
    assert.equal(f.owner.text(turnId), "Old scope");
    assert.ok(f.timers.size > 0);
    identity = { ...identity, epoch: 2 };
    assert.notEqual(getQueryRuntime(), previous);
    assert.equal(f.sockets[0]!.closed, true);
    assert.equal(f.timers.size, 0);
    assert.equal(f.owner.text(turnId), null);
    f.frame({ type: "delta", streamId: "private", turnId, from: 1, next: 2, text: "Late" });
    assert.equal(f.owner.text(turnId), null);
  } finally {
    f.close();
    configureQueryIdentity(() => null);
    getQueryRuntime();
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

void it("native segment ranges apply text before ACK; duplicate, gap and overlap cannot duplicate text", async () => {
  const f = fixture();
  try {
    f.owner.subscribe(() => {});
    await f.open();
    const turnId = randomUUID();
    const base = { streamId: "native-stream", turnId };
    const socket = f.sockets[0]!;
    socket.onSend = () => assert.equal(f.owner.text(turnId), "Initial");
    f.frame({ type: "reset", ...base, from: 0, next: 12, text: "Initial" });
    delete socket.onSend;
    f.frame({ type: "delta", ...base, from: 12, next: 17, text: " answer" });
    f.frame({ type: "delta", ...base, from: 12, next: 17, text: " answer" });
    assert.equal(f.owner.text(turnId), "Initial answer");
    assert.equal(socket.sent.at(-1)?.next, 17);
    f.frame({ type: "delta", ...base, from: 20, next: 21, text: "gap" });
    assert.equal(socket.sent.at(-1)?.type, "resume");
    f.frame({ type: "delta", ...base, from: 16, next: 19, text: "overlap" });
    assert.equal(socket.sent.at(-1)?.type, "resume");
    assert.equal(f.owner.text(turnId), "Initial answer");
    f.frame({ type: "reset", ...base, from: 0, next: 19, text: "Exact recovered answer" });
    assert.equal(f.owner.text(turnId), "Exact recovered answer");
    assert.equal(socket.sent.at(-1)?.next, 19);
    socket.handlers.error();
    await f.advance(1_000);
    await f.open();
    assert.equal(f.sockets.length, 2);
    assert.deepEqual(Object.keys(f.sockets[1]!.sent[0]!).sort(), ["connectionId", "type"]);
    f.frame({ type: "delta", ...base, from: 19, next: 20, text: "old socket" }, socket);
    assert.equal(f.owner.text(turnId), "Exact recovered answer");
  } finally {
    f.close();
  }
});

void it("retryable reset exhaustion reacquires a lease and resumes exact text after close 1013", async () => {
  const f = fixture();
  try {
    f.owner.subscribe(() => {});
    await f.open();
    const turnId = randomUUID();
    const range = { streamId: "native", turnId };
    f.frame({ type: "reset", ...range, from: 0, next: 3, text: "Before disconnect" });
    const old = f.sockets[0]!;
    old.handlers.close(1013);
    assert.equal(f.owner.healthy(), false);
    await f.advance(1_000);
    await f.open();
    assert.equal(f.state.leases, 2);
    assert.equal(f.sockets.length, 2);
    assert.equal(f.sockets[1]!.sent[0]?.type, "resume");
    f.frame({ type: "reset", ...range, from: 0, next: 5, text: "Exact recovered native text" });
    f.frame({ type: "delta", ...range, from: 5, next: 7, text: " and continuation" });
    f.frame({ type: "delta", ...range, from: 5, next: 7, text: " and continuation" });
    assert.equal(f.owner.text(turnId), "Exact recovered native text and continuation");
    assert.equal(f.sockets[1]!.sent.at(-1)?.next, 7);
    assert.deepEqual(f.terminals, []);
    assert.equal(f.owner.healthy(), true);
  } finally {
    f.close();
  }
});

void it("many terminal-only turns retire settled identities while retaining current deduplication", async () => {
  const f = fixture();
  try {
    f.owner.subscribe(() => {});
    await f.open();
    const turns = Array.from({ length: 200 }, () => randomUUID());
    for (const turnId of turns) {
      f.frame({ type: "terminal", turnId, status: "cancelled" });
      await flush();
    }
    assert.equal(f.terminals.length, turns.length);
    f.frame({ type: "terminal", turnId: turns.at(-1)!, status: "cancelled" });
    await flush();
    assert.equal(f.terminals.length, turns.length);
    // Retired terminal identities do not stay in a thread-lifetime dedupe store.
    f.frame({ type: "terminal", turnId: turns[0]!, status: "cancelled" });
    await flush();
    assert.equal(f.terminals.length, turns.length + 1);
    assert.equal(f.sockets.length, 1);
  } finally {
    f.close();
  }
});

void it("terminal refresh backpressure bounds pending work and reconnects after it settles", async () => {
  const originalInfo = console.info;
  const reports: unknown[][] = [];
  console.info = (...args: unknown[]) => reports.push(args);
  const pending: Array<() => void> = [];
  const f = fixture({
    onTerminal: () => new Promise<void>((resolve) => pending.push(resolve)),
  });
  try {
    f.owner.subscribe(() => {});
    await f.open();
    const turns = Array.from({ length: 200 }, () => randomUUID());
    for (const turnId of turns) f.frame({ type: "terminal", turnId, status: "failed" });
    await flush();
    assert.equal(pending.length, 8);
    assert.equal(f.sockets[0]!.closed, true);
    assert.equal(reports.length, 1);
    for (const resolve of pending) resolve();
    await flush();
    await f.advance(1_000);
    await f.open();
    f.frame({ type: "terminal", turnId: turns.at(-1)!, status: "failed" });
    await flush();
    assert.equal(pending.length, 9);
    pending.at(-1)!();
    await flush();
    assert.equal(f.sockets.length, 2);
  } finally {
    f.close();
    console.info = originalInfo;
  }
});

void it("a pending terminal refresh still recovers on failure after a newer text reset", async () => {
  const originalError = console.error;
  const reports: unknown[][] = [];
  console.error = (...args: unknown[]) => reports.push(args);
  let reject!: (error: Error) => void;
  let refreshes = 0;
  const f = fixture({
    onTerminal: () => {
      refreshes++;
      return new Promise<void>((_resolve, fail) => {
        reject = fail;
      });
    },
  });
  try {
    f.owner.subscribe(() => {});
    await f.open();
    const oldTurn = randomUUID();
    f.frame({ type: "terminal", turnId: oldTurn, status: "failed" });
    await flush();
    const newTurn = randomUUID();
    f.frame({
      type: "reset",
      streamId: "new",
      turnId: newTurn,
      from: 0,
      next: 2,
      text: "New turn",
    });
    f.frame({ type: "terminal", turnId: oldTurn, status: "failed" });
    await flush();
    assert.equal(refreshes, 1);
    assert.equal(f.owner.text(newTurn), "New turn");
    reject(new Error("SQL refresh unavailable"));
    await flush();
    assert.equal(reports.length, 1);
    assert.equal(f.sockets[0]!.closed, true);
    await f.advance(1_000);
    assert.equal(f.sockets.length, 2);
  } finally {
    f.close();
    console.error = originalError;
  }
});

void it("runtime disposal clears private output and closes unmounted sockets; late lease completions are ignored", async () => {
  const f = fixture();
  try {
    const unmount = f.owner.subscribe(() => {});
    await f.open();
    const turnId = randomUUID();
    f.frame({ type: "reset", streamId: "private", turnId, from: 0, next: 2, text: "Private" });
    unmount();
    f.state.current = false;
    disposeAssistantOutputRuntime(f.runtime);
    assert.equal(f.sockets[0]!.closed, true);
    assert.equal(f.timers.size, 0);
    assert.equal(f.owner.text(turnId), null);
    f.frame({ type: "terminal", turnId, status: "succeeded" });
    assert.deepEqual(f.terminals, []);
  } finally {
    f.close();
  }
  let resolve!: (lease: { ticket: string; expiresAt: string }) => void;
  const late = fixture({
    lease: () =>
      new Promise((done) => {
        resolve = done;
      }),
  });
  late.owner.subscribe(() => {});
  late.close();
  resolve({ ticket: "a".repeat(64), expiresAt: "2026-11-30T12:00:30Z" });
  await flush();
  assert.equal(late.sockets.length, 0);
});

void it("revoked reauthorization clears output without reconnecting; terminal failures are reported and recoverable", async () => {
  const originalInfo = console.info;
  const originalError = console.error;
  const reports: unknown[][] = [];
  console.info = (...args: unknown[]) => reports.push(args);
  console.error = (...args: unknown[]) => reports.push(args);
  const f = fixture();
  try {
    f.owner.subscribe(() => {});
    await f.open();
    const turnId = randomUUID();
    f.frame({ type: "reset", streamId: "s", turnId, from: 0, next: 1, text: "Private" });
    f.session.lease = () => Promise.reject(new ApiError("Revoked", 403));
    await f.advance(22_000);
    assert.equal(f.sockets[0]!.closed, true);
    assert.equal(f.owner.text(turnId), null);
    assert.equal(f.timers.size, 0);
    assert.equal(reports.length, 1);
  } finally {
    f.close();
    console.info = originalInfo;
    console.error = originalError;
  }
  const failures: unknown[][] = [];
  console.error = (...args: unknown[]) => failures.push(args);
  const failed = fixture({
    onTerminal: () => {
      throw new Error("Unavailable SQL");
    },
  });
  try {
    failed.owner.subscribe(() => {});
    await failed.open();
    failed.frame({ type: "terminal", turnId: randomUUID(), status: "succeeded" });
    await flush();
    assert.equal(failures.length, 1);
    assert.equal(failed.sockets[0]!.closed, true);
    await failed.advance(1_000);
    assert.equal(failed.sockets.length, 2);
  } finally {
    failed.close();
    console.error = originalError;
  }
});
