import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { builtinModules } from "node:module";
import { before, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";
import { Miniflare, Response, type Request } from "miniflare";
import { z } from "zod";

import { AssistantThreadOutput } from "../../src/ai/assistant/output.ts";
import { assistantPolicySchema } from "../../src/config/assistant.ts";
import {
  assistantOutputFrameSchema,
  assistantOutputLeaseSchema,
  assistantOutputV2FrameSchema,
  ASSISTANT_OUTPUT_PROTOCOL_V2,
  type AssistantOutputFrame,
  type AssistantOutputV2Frame,
} from "../../src/contracts/assistant/output.ts";

const workspaceId = "10000000-0000-4000-8000-000000000001";
const threadId = "10000000-0000-4000-8000-000000000002";
const turnId = "10000000-0000-4000-8000-000000000003";
const otherId = "10000000-0000-4000-8000-000000000004";
const policy = assistantPolicySchema.parse({
  version: "assistant-v1",
  skillVersion: "assistant-skills-v1",
  model: "@cf/fixture/local-only",
  budgetId: "10000000-0000-4000-8000-000000000005",
  rateVersionId: "10000000-0000-4000-8000-000000000006",
  timeoutMs: 60_000,
});
let script: string;

before(async () => {
  const result = await build({
    absWorkingDir: fileURLToPath(new URL("../../", import.meta.url)),
    entryPoints: ["tests/worker/assistant-output.fixture.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    mainFields: ["browser", "module", "main"],
    conditions: ["workerd", "react-server"],
    external: ["node:*", "cloudflare:*"],
    target: "es2022",
    plugins: [
      {
        name: "node-builtins",
        setup(builder) {
          builder.onResolve({ filter: /^[a-z_]+$/ }, (args) =>
            builtinModules.includes(args.path)
              ? { path: `node:${args.path}`, external: true }
              : undefined,
          );
        },
      },
    ],
  });
  assert.ok(result.outputFiles[0]);
  script = result.outputFiles[0].text;
});

function fixture(t: TestContext, options: { rejectPublication?: boolean } = {}) {
  let status = "queued";
  let activeTurnId = turnId;
  let actorId = workspaceId;
  let executionUnavailable = false;
  let exportOutage = false;
  let modelCalls = 0;
  let admissions = 0;
  let completionCalls = 0;
  let executionCalls = 0;
  let outputCalls = 0;
  let outputBoundaryChange: "revoked" | "failed" | null = null;
  let modelController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let modelStarted = Promise.withResolvers<void>();
  let published = Promise.withResolvers<void>();
  let attemptedPublication = Promise.withResolvers<void>();
  const firstOutputCheck = Promise.withResolvers<void>();
  const unexpected: string[] = [];

  async function outbound(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== "https://assistant-service.test") {
      unexpected.push(request.url);

      return new Response("Unexpected request", { status: 502 });
    }
    if (url.pathname === "/model") {
      modelCalls++;

      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            modelController = controller;
            modelStarted.resolve();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    const args = z.array(z.unknown()).parse(await request.json());
    switch (url.pathname) {
      case "/outputThread": {
        outputCalls++;
        // Mint, open, pre-read, then the delivery-boundary authorization.
        if (outputCalls === 4 && outputBoundaryChange === "revoked") executionUnavailable = true;
        if (outputCalls === 4 && outputBoundaryChange === "failed") status = "failed";
        const principal = z.object({ id: z.string() }).parse(args[0]);
        if (executionUnavailable || principal.id !== actorId) {
          return Response.json(null);
        }

        return Response.json({
          threadId,
          turn: { id: activeTurnId, threadId, status },
        });
      }
      case "/execution":
        executionCalls++;
        if (executionCalls === 3) firstOutputCheck.resolve();
        if (executionUnavailable) return new Response("Revoked", { status: 403 });

        return Response.json({
          principal: { id: actorId, email: null },
          thread: {
            id: threadId,
            noteId: null,
            title: "Output test",
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
          },
          turn: {
            id: activeTurnId,
            threadId,
            status,
            error: null,
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
          },
          text: "Hello",
          policy,
        });
      case "/beginTurn":
        status = "running";

        return Response.json(true);
      case "/history":
        return Response.json([]);
      case "/authorize":
        return Response.json(null);
      case "/isCancelled":
        return Response.json(status === "cancelled");
      case "/admitModelRequest":
        admissions++;

        return Response.json(null);
      case "/completeTurn":
        completionCalls++;
        attemptedPublication.resolve();
        if (exportOutage) return new Response("Unavailable", { status: 503 });
        if (options.rejectPublication) {
          return new Response("Source conflict", {
            status: 409,
            headers: { "x-fixture-error-code": "conflict" },
          });
        }
        status = "succeeded";
        published.resolve();

        return Response.json(null);
      case "/failTurn":
        if (status !== "cancelled") status = String(args[2]);
        published.resolve();

        return Response.json(null);
      case "/cancelTurn":
        status = "cancelled";
        published.resolve();

        return Response.json(null);
      default:
        unexpected.push(request.url);

        return new Response("Unexpected operation", { status: 502 });
    }
  }
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: "assistant-output-test",
          compatibilityDate: "2026-11-13",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm", contents: script } },
          },
          exports: { AssistantAgent: { type: "durable-object", storage: "sqlite" } },
          env: {
            ASSISTANT_ENABLED: { type: "text", value: "true" },
            ASSISTANT_MODEL: { type: "text", value: policy.model },
            ASSISTANT_AGENT: {
              type: "durable-object",
              worker: "assistant-output-test",
              exportName: "AssistantAgent",
            },
          },
        },
        dev: { outboundService: { type: "fetcher", handler: outbound } },
      },
    ],
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(unexpected, []);
  });
  async function request(path: string, extra: Record<string, string> = {}) {
    const query = new URLSearchParams({ workspaceId, threadId, turnId: activeTurnId, ...extra });

    return mf.dispatchFetch(`https://fixture.test${path}?${query.toString()}`);
  }
  async function threadRequest(path: string, extra: Record<string, string> = {}, body?: unknown) {
    const query = new URLSearchParams({ workspaceId, threadId, ...extra });
    return mf.dispatchFetch(`https://fixture.test${path}?${query.toString()}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function lease() {
    const response = await request("/lease");
    assert.equal(response.status, 200);

    return assistantOutputLeaseSchema.parse(await response.json());
  }
  async function open(ticket?: string) {
    const response = await request("/output", { ticket: ticket ?? (await lease()).ticket });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.getReader();
    let buffer = "";
    const decoder = new TextDecoder();
    async function next(): Promise<AssistantOutputFrame | null> {
      while (!buffer.includes("\n")) {
        const result = await reader.read();
        if (result.done) return null;
        const value: unknown = result.value;
        assert.ok(value instanceof Uint8Array);
        buffer += decoder.decode(value, { stream: true });
      }
      const end = buffer.indexOf("\n");
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);

      return assistantOutputFrameSchema.parse(JSON.parse(line));
    }

    return { next, cancel: () => reader.cancel() };
  }
  async function threadLease() {
    const response = await threadRequest("/thread-lease");
    assert.equal(response.status, 200);
    return assistantOutputLeaseSchema.parse(await response.json());
  }
  async function openThread(ticket?: string) {
    const leaseResult = ticket ? null : await threadLease();
    const credential = ticket ?? leaseResult!.ticket;
    const connectionId = randomUUID().replaceAll("-", "");
    const response = await threadRequest("/thread-output", {
      ticket: credential,
      connectionId,
    });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.getReader();
    let buffer = "";
    const decoder = new TextDecoder();
    async function next(): Promise<AssistantOutputV2Frame | null> {
      while (!buffer.includes("\n")) {
        const result = await reader.read();
        if (result.done) return null;
        const value: unknown = result.value;
        assert.ok(value instanceof Uint8Array);
        buffer += decoder.decode(value, { stream: true });
      }
      const end = buffer.indexOf("\n");
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      return assistantOutputV2FrameSchema.parse(JSON.parse(line));
    }
    async function acknowledge(frame: AssistantOutputV2Frame) {
      if (frame.type === "terminal") return;
      const result = await threadRequest(
        "/thread-ack",
        {},
        {
          type: "ack",
          connectionId,
          streamId: frame.streamId,
          turnId: frame.turnId,
          next: frame.next,
        },
      );
      assert.equal(result.status, 200);
    }
    return { connectionId, next, acknowledge, cancel: () => reader.cancel() };
  }
  async function openSocket() {
    const lease = await threadLease();
    const query = new URLSearchParams({ workspaceId, threadId });
    const response = await mf.dispatchFetch(
      `https://fixture.test/api/assistant/output?${query.toString()}`,
      {
        headers: {
          upgrade: "websocket",
          origin: "https://fixture.test",
          "sec-websocket-protocol": `${ASSISTANT_OUTPUT_PROTOCOL_V2}, ${lease.ticket}`,
        },
      },
    );
    assert.equal(response.status, 101);
    assert.equal(response.headers.get("sec-websocket-protocol"), ASSISTANT_OUTPUT_PROTOCOL_V2);
    const socket = response.webSocket;
    assert.ok(socket);
    const connectionId = randomUUID().replaceAll("-", "");
    const received: AssistantOutputV2Frame[] = [];
    const queue: AssistantOutputV2Frame[] = [];
    const closed = Promise.withResolvers<number>();
    let pending: ReturnType<typeof Promise.withResolvers<AssistantOutputV2Frame | null>> | null =
      null;
    let ended = false;
    socket.addEventListener("message", (event) => {
      assert.equal(typeof event.data, "string");
      const frame = assistantOutputV2FrameSchema.parse(JSON.parse(event.data as string));
      received.push(frame);
      if (pending) {
        pending.resolve(frame);
        pending = null;
      } else {
        queue.push(frame);
      }
    });
    socket.addEventListener("close", (event) => {
      ended = true;
      pending?.resolve(null);
      pending = null;
      closed.resolve(event.code);
    });
    socket.accept();
    const control = (value: Record<string, unknown>) =>
      socket.send(JSON.stringify({ connectionId, ...value }));
    control({ type: "resume" });
    return {
      received,
      expiresAt: lease.expiresAt,
      closed: closed.promise,
      control,
      next(): Promise<AssistantOutputV2Frame | null> {
        const frame = queue.shift();
        if (frame) return Promise.resolve(frame);
        if (ended) return Promise.resolve(null);
        assert.equal(pending, null, "one pending receive");
        pending = Promise.withResolvers<AssistantOutputV2Frame | null>();
        return pending.promise;
      },
      acknowledge(frame: AssistantOutputV2Frame) {
        if (frame.type === "terminal") return;
        control({
          type: "ack",
          streamId: frame.streamId,
          turnId: frame.turnId,
          next: frame.next,
        });
      },
      async renew() {
        const lease = await threadLease();
        control({ type: "reauth", ticket: lease.ticket });
        return lease;
      },
      cancel: () => socket.close(1000, "Test complete."),
    };
  }
  function send(delta: Record<string, unknown>) {
    assert.ok(modelController);
    modelController.enqueue(
      new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`),
    );
  }
  function finish() {
    assert.ok(modelController);
    modelController.enqueue(
      new TextEncoder().encode(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`,
      ),
    );
    modelController.close();
  }

  return {
    request,
    threadRequest,
    lease,
    threadLease,
    open,
    openThread,
    openSocket,
    send,
    finish,
    get modelStarted() {
      return modelStarted.promise;
    },
    get published() {
      return published.promise;
    },
    get attemptedPublication() {
      return attemptedPublication.promise;
    },
    firstOutputCheck: firstOutputCheck.promise,
    counts: () => ({ modelCalls, admissions, completionCalls, executionCalls, outputCalls }),
    nextTurn: () => {
      activeTurnId = otherId;
      status = "queued";
      modelStarted = Promise.withResolvers<void>();
      published = Promise.withResolvers<void>();
      attemptedPublication = Promise.withResolvers<void>();
    },
    changeAtOutputBoundary: (change: "revoked" | "failed") => {
      outputBoundaryChange = change;
    },
    changeActor: () => {
      actorId = otherId;
    },
    revoke: () => {
      executionUnavailable = true;
    },
    setOutage: (value: boolean) => {
      exportOutage = value;
    },
  };
}

void test(
  "output tickets reject wrong actor/thread/turn, malformed input and concurrent replay",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t);
    for (const extra of [{ actorId: otherId }, { threadId: otherId }, { turnId: otherId }]) {
      assert.equal((await worker.request("/lease", extra)).status, 403);
    }
    assert.equal((await worker.request("/output", { ticket: "invalid" })).status, 403);
    const lease = await worker.lease();
    const responses = await Promise.all([
      worker.request("/output", { ticket: lease.ticket }),
      worker.request("/output", { ticket: lease.ticket }),
    ]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 403]);
    for (const response of responses) await response.body?.cancel();
    const otherLease = await worker.lease();
    assert.equal(
      (await worker.request("/output", { ticket: otherLease.ticket, turnId: otherId })).status,
      403,
    );
    assert.equal((await worker.request("/output", { ticket: otherLease.ticket })).status, 403);
    assert.equal(worker.counts().modelCalls, 0);
    assert.equal(worker.counts().admissions, 0);
  },
);

void test(
  "a connection before native submission streams text only and reconnect replays without inference",
  { timeout: 20_000 },
  async (t) => {
    const worker = fixture(t);
    const output = await worker.open();
    assert.equal((await worker.request("/start")).status, 200);
    await worker.modelStarted;
    worker.send({ reasoning_content: "PRIVATE reasoning" });
    worker.send({ content: "Hello" });
    let snapshot = await output.next();
    if (snapshot?.type === "snapshot" && snapshot.text === "") {
      assert.deepEqual(snapshot, { type: "snapshot", turnId, text: "" });
      snapshot = await output.next();
    }
    assert.deepEqual(snapshot, { type: "snapshot", turnId, text: "Hello" });
    await output.cancel();
    const reconnect = await worker.open();
    assert.deepEqual(await reconnect.next(), { type: "snapshot", turnId, text: "Hello" });
    worker.send({ content: " world" });
    assert.deepEqual(await reconnect.next(), { type: "snapshot", turnId, text: "Hello world" });
    worker.finish();
    await worker.published;
    assert.deepEqual(await reconnect.next(), { type: "terminal", turnId, status: "succeeded" });
    assert.equal(await reconnect.next(), null);
    const completed = await worker.open();
    assert.deepEqual(await completed.next(), { type: "snapshot", turnId, text: "Hello world" });
    assert.deepEqual(await completed.next(), { type: "terminal", turnId, status: "succeeded" });
    assert.equal(await completed.next(), null);
    assert.equal(worker.counts().modelCalls, 1);
    assert.equal(worker.counts().admissions, 1);
  },
);

void test(
  "v2 streams native segment ranges, requires applied ACKs, and keeps a thread socket through SQL terminal",
  { timeout: 20_000 },
  async (t) => {
    const worker = fixture(t);
    const output = await worker.openThread();
    try {
      assert.equal((await worker.request("/start")).status, 200);
      await worker.modelStarted;

      worker.send({ content: "Hello" });
      let first: AssistantOutputV2Frame | null;
      do {
        first = await output.next();
        assert.ok(first);
        if (first.type !== "terminal") await output.acknowledge(first);
      } while (first.type === "reset" && !first.text);
      assert.ok(first.type === "reset" || first.type === "delta");
      assert.equal(first.text, "Hello");
      assert.equal(first.from, 0);
      assert.ok(first.next > first.from);

      worker.send({ content: " world" });
      const second = await output.next();
      assert.ok(second);
      assert.equal(second.type, "delta");
      assert.equal(second.from, first.next);
      assert.ok(second.next > second.from);
      assert.equal(second.text, " world");
      await output.acknowledge(second);

      worker.finish();
      await worker.published;
      let terminal: AssistantOutputV2Frame | null;
      do {
        terminal = await output.next();
        assert.ok(terminal);
        if (terminal.type !== "terminal") await output.acknowledge(terminal);
      } while (terminal.type !== "terminal");
      assert.deepEqual(terminal, { type: "terminal", turnId, status: "succeeded" });
      assert.equal(worker.counts().modelCalls, 1);
      assert.equal(worker.counts().admissions, 1);
      await output.cancel();
    } finally {
      await output.cancel();
    }
  },
);

void test(
  "v2 real websocket carries two SQL-published turns and reauthorizes in place",
  { timeout: 20_000 },
  async (t) => {
    const worker = fixture(t);
    const socket = await worker.openSocket();
    t.after(() => socket.cancel());
    for (const id of [turnId, otherId]) {
      if (id === otherId) worker.nextTurn();
      assert.equal((await worker.request("/start")).status, 200);
      await worker.modelStarted;
      worker.send({ content: `Reply ${id}` });
      let frame: AssistantOutputV2Frame | null;
      do {
        frame = await socket.next();
        assert.ok(frame && frame.type !== "terminal");
        socket.acknowledge(frame);
      } while (!frame.text);
      assert.equal(frame.turnId, id);
      assert.equal(frame.text, `Reply ${id}`);
      worker.finish();
      await worker.published;
      do {
        frame = await socket.next();
        assert.ok(frame);
        socket.acknowledge(frame);
      } while (frame.type !== "terminal");
      assert.deepEqual(frame, { type: "terminal", turnId: id, status: "succeeded" });
      await socket.renew();
    }
    assert.equal(worker.counts().modelCalls, 2);
    assert.equal(worker.counts().admissions, 2);
  },
);

void test(
  "v2 websocket reconnect resets exact native text without another model admission",
  { timeout: 20_000 },
  async (t) => {
    const worker = fixture(t);
    const first = await worker.openSocket();
    await worker.request("/start");
    await worker.modelStarted;
    worker.send({ content: "First" });
    let frame = await first.next();
    while (frame && frame.type !== "terminal" && !frame.text) {
      first.acknowledge(frame);
      frame = await first.next();
    }
    assert.ok(frame && frame.type !== "terminal");
    assert.equal(frame.text, "First");
    first.cancel();
    await first.closed;
    worker.send({ content: " second" });
    const reconnect = await worker.openSocket();
    t.after(() => reconnect.cancel());
    const reset = await reconnect.next();
    assert.ok(reset && reset.type === "reset");
    assert.equal(reset.text, "First second");
    reconnect.acknowledge(reset);
    worker.finish();
    await worker.published;
    assert.equal(worker.counts().modelCalls, 1);
    assert.equal(worker.counts().admissions, 1);
  },
);

void test(
  "v2 slow socket bounds unacknowledged output and resets reclaimed native text before SQL publication",
  { timeout: 20_000 },
  async (t) => {
    const worker = fixture(t);
    worker.setOutage(true);
    const socket = await worker.openSocket();
    t.after(() => socket.cancel());
    await worker.request("/start");
    await worker.modelStarted;
    worker.send({ content: "Start" });
    let first = await socket.next();
    while (first && first.type !== "terminal" && !first.text) {
      socket.acknowledge(first);
      first = await socket.next();
    }
    assert.ok(first && first.type !== "terminal");
    assert.equal(first.text, "Start");
    const framesBeforeLag = socket.received.length;
    for (let i = 0; i < 100; i++) worker.send({ content: " more" });
    worker.finish();
    await worker.attemptedPublication;
    await socket.renew();
    await delay(600); // More than two transport batch intervals after native completion.
    assert.equal(socket.received.length, framesBeforeLag, "one unacknowledged native range");
    socket.acknowledge(first);
    const reset = await socket.next();
    assert.ok(reset && reset.type === "reset");
    assert.match(reset.streamId, /^persisted:/);
    assert.equal(reset.text, `Start${" more".repeat(100)}`);
    assert.equal(reset.next, 0, "persisted message is a reset, not a fabricated native cursor");
    socket.acknowledge(reset);
    await delay(300);
    assert.ok(socket.received.every((frame) => frame.type !== "terminal"));
    worker.setOutage(false);
    await worker.request("/export");
    await worker.published;
    assert.deepEqual(await socket.next(), { type: "terminal", turnId, status: "succeeded" });
    assert.equal(worker.counts().modelCalls, 1);
    assert.equal(worker.counts().admissions, 1);
  },
);

for (const change of ["changeActor", "revoke"] as const) {
  void test(
    `v2 ${change} closes even while waiting for a withheld ACK`,
    { timeout: 12_000 },
    async (t) => {
      const worker = fixture(t);
      const socket = await worker.openSocket();
      await worker.request("/start");
      await worker.modelStarted;
      worker.send({ content: "Allowed" });
      const first = await socket.next();
      assert.ok(first && first.type !== "terminal");
      const delivered = socket.received.length;
      worker[change]();
      worker.send({ content: " forbidden" });
      await socket.closed;
      assert.equal(socket.received.length, delivered);
      worker.finish();
      assert.equal(worker.counts().modelCalls, 1);
    },
  );
}

void test(
  "v2 websocket remains live beyond the original 30-second deadline after in-place reauthorization",
  { timeout: 45_000 },
  async (t) => {
    const worker = fixture(t);
    const socket = await worker.openSocket();
    t.after(() => socket.cancel());
    await delay(15_000);
    const renewed = await socket.renew();
    assert.ok(Date.parse(renewed.expiresAt) > Date.parse(socket.expiresAt));
    await delay(Math.max(0, Date.parse(socket.expiresAt) - Date.now()) + 500);
    assert.equal((await worker.request("/start")).status, 200);
    await worker.modelStarted;
    worker.send({ content: "Still connected" });
    let frame = await socket.next();
    while (frame && frame.type !== "terminal" && !frame.text) {
      socket.acknowledge(frame);
      frame = await socket.next();
    }
    assert.ok(frame && frame.type !== "terminal");
    assert.equal(frame.text, "Still connected");
    socket.acknowledge(frame);
    worker.finish();
    await worker.published;
    assert.equal(worker.counts().modelCalls, 1);
    assert.ok(worker.counts().outputCalls < 25, "idle authorization must stay bounded");
  },
);

void test(
  "v2 repeated resume without applied ACK closes the real socket without queuing replacements",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t);
    const socket = await worker.openSocket();
    await worker.request("/start");
    await worker.modelStarted;
    worker.send({ content: "Only one outstanding range" });
    const first = await socket.next();
    assert.ok(first && first.type !== "terminal");
    const delivered = socket.received.length;
    for (let i = 0; i < 100; i++) socket.control({ type: "resume" });
    assert.equal(await socket.closed, 1013, "bounded observer exhaustion is retryable");
    assert.equal(socket.received.length, delivered, "resume cannot clear the outbound ACK budget");
    worker.finish();
    await worker.published;
    const reconnect = await worker.openSocket();
    t.after(() => reconnect.cancel());
    const reset = await reconnect.next();
    assert.ok(reset && reset.type === "reset");
    assert.equal(reset.text, "Only one outstanding range");
    reconnect.acknowledge(reset);
    assert.equal(worker.counts().modelCalls, 1);
    assert.equal(worker.counts().admissions, 1);
  },
);

void test(
  "v2 repeated resume after a terminal reset requires new transport progress",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t);
    await worker.request("/cancel");
    const socket = await worker.openSocket();
    assert.deepEqual(await socket.next(), { type: "terminal", turnId, status: "cancelled" });
    socket.control({ type: "resume" });
    assert.deepEqual(await socket.next(), { type: "terminal", turnId, status: "cancelled" });
    socket.control({ type: "resume" });
    assert.equal(await socket.closed, 1013, "reset exhaustion must reconnect, not revoke scope");
    assert.equal(socket.received.length, 2, "terminal frames cannot be replayed without bound");
    assert.equal(worker.counts().modelCalls, 0);
  },
);

for (const pause of ["authorization", "native-read"] as const) {
  void test(
    `v2 reset during held ${pause} fences the old pump and keeps the replacement ACK live`,
    { timeout: 5_000 },
    async (t) => {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      let authorizations = 0;
      let reads = 0;
      const output = new AssistantThreadOutput({
        async thread() {
          authorizations++;
          if (pause === "authorization" && authorizations === 3) {
            entered.resolve();
            await released.promise;
          }
          return { threadId, turn: { id: turnId, threadId, status: "running" } };
        },
        async range(_turnId, from) {
          reads++;
          if (pause === "native-read" && reads === 1) {
            entered.resolve();
            await released.promise;
            return {
              streamId: "native",
              from,
              next: 1,
              text: "Stale pre-reset result",
              lastTextId: "text",
              reset: from === 0,
            };
          }
          return {
            streamId: "native",
            from,
            next: from + 1,
            text: from === 0 ? "Replacement" : " continued",
            lastTextId: "text",
            reset: from === 0,
          };
        },
      });
      const scope = { workspaceId, threadId, actorId: workspaceId };
      const lease = await output.createLease(scope);
      const connectionId = randomUUID().replaceAll("-", "");
      const stream = await output.open({
        workspaceId,
        threadId,
        connectionId,
        ticket: lease.ticket,
      });
      const reader = stream.getReader();
      t.after(async () => {
        released.resolve();
        await reader.cancel();
      });
      await entered.promise;
      assert.equal(output.reset(connectionId), true);
      assert.equal(output.reset(connectionId), true, "pending resets coalesce before consumption");
      released.resolve();
      const next = async () => {
        const result = await reader.read();
        assert.equal(result.done, false);
        return assistantOutputV2FrameSchema.parse(
          JSON.parse(new TextDecoder().decode(result.value)),
        );
      };
      const reset = await next();
      assert.ok(reset.type === "reset");
      assert.equal(reset.text, "Replacement", "the pre-reset pump must not emit its result");
      output.wake(); // The next native append arrives while this range awaits ACK.
      await output.acknowledge({
        type: "ack",
        connectionId,
        streamId: reset.streamId,
        turnId,
        next: reset.next,
      });
      const delta = await next();
      assert.ok(delta.type === "delta");
      assert.equal(delta.from, reset.next);
      assert.equal(delta.text, " continued", "the replacement ACK releases the next native range");
    },
  );
}

void test(
  "v2 empty wakes use one live check, applied ACKs do not poll, and producer bursts stay batched",
  { timeout: 5_000 },
  async (t) => {
    let authorizations = 0;
    let reads = 0;
    let cursor = 10;
    let text = "";
    let revoked = false;
    const output = new AssistantThreadOutput({
      thread() {
        authorizations++;
        return Promise.resolve(
          revoked ? null : { threadId, turn: { id: turnId, threadId, status: "running" as const } },
        );
      },
      range(_turnId, from) {
        reads++;
        return Promise.resolve({
          streamId: "native",
          from,
          next: cursor,
          text: cursor > from ? text : "",
          lastTextId: "text",
          reset: from === 0,
        });
      },
    });
    const lease = await output.createLease({ workspaceId, threadId, actorId: workspaceId });
    const connectionId = randomUUID().replaceAll("-", "");
    const stream = await output.open({ workspaceId, threadId, connectionId, ticket: lease.ticket });
    const reader = stream.getReader();
    t.after(() => reader.cancel());
    let delivered = false;
    const first = reader.read().then((result) => {
      delivered = true;
      return result;
    });
    await delay(300);
    assert.equal(delivered, false, "metadata-only segments must not occupy the one-range ACK slot");
    assert.equal(authorizations, 3, "mint, open and one idle authorization");
    assert.equal(reads, 1);

    cursor = 100;
    text = "Answer";
    for (let index = 0; index < 100; index++) output.wake();
    const frame = assistantOutputV2FrameSchema.parse(
      JSON.parse(new TextDecoder().decode((await first).value)),
    );
    assert.ok(frame.type === "reset");
    assert.equal(frame.text, "Answer");
    assert.equal(frame.next, 100);
    assert.equal(authorizations, 5, "one pre-read and one delivery check for the whole burst");
    assert.equal(reads, 2);
    const ack = { type: "ack", connectionId, streamId: frame.streamId, turnId, next: frame.next };
    await output.acknowledge(ack);
    await output.acknowledge(ack);
    await delay(300);
    assert.equal(authorizations, 5, "ACK/pull/duplicate ACK must not invent native changes");
    assert.equal(reads, 2);

    output.wake();
    await delay(300);
    assert.equal(authorizations, 6, "no-progress producer wake retains one live authorization");
    assert.equal(reads, 3);
    revoked = true;
    output.wake();
    assert.equal((await reader.read()).done, true, "revocation still closes before further output");
  },
);

void test(
  "v2 a held delivery check does not add another batch interval before queued text",
  { timeout: 3_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let authorizations = 0;
    const output = new AssistantThreadOutput({
      async thread() {
        authorizations++;
        if (authorizations === 4) {
          entered.resolve();
          await released.promise;
        }
        return { threadId, turn: { id: turnId, threadId, status: "running" } };
      },
      range(_turnId, from) {
        return Promise.resolve({
          streamId: "native",
          from,
          next: from + 1,
          text: from === 0 ? "First" : " next",
          lastTextId: "text",
          reset: from === 0,
        });
      },
    });
    const lease = await output.createLease({ workspaceId, threadId, actorId: workspaceId });
    const connectionId = randomUUID().replaceAll("-", "");
    const stream = await output.open({ workspaceId, threadId, connectionId, ticket: lease.ticket });
    const reader = stream.getReader();
    t.after(async () => {
      released.resolve();
      await reader.cancel();
    });
    t.mock.timers.tick(0);
    await entered.promise;
    output.wake();
    t.mock.timers.tick(400);
    released.resolve();
    const first = assistantOutputV2FrameSchema.parse(
      JSON.parse(new TextDecoder().decode((await reader.read()).value)),
    );
    assert.ok(first.type === "reset");
    await output.acknowledge({
      type: "ack",
      connectionId,
      streamId: first.streamId,
      turnId,
      next: first.next,
    });
    t.mock.timers.tick(0);
    const next = assistantOutputV2FrameSchema.parse(
      JSON.parse(new TextDecoder().decode((await reader.read()).value)),
    );
    assert.ok(next.type === "delta");
    assert.equal(next.text, " next");
    assert.equal(Date.now(), 1_000_400, "queued text starts without advancing another 250 ms");
  },
);

void test(
  "v2 admission wake during a held empty authority read survives to the next batch",
  { timeout: 3_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let authorizations = 0;
    let admitted = false;
    const output = new AssistantThreadOutput({
      async thread() {
        authorizations++;
        const turn = admitted ? { id: turnId, threadId, status: "running" as const } : null;
        if (authorizations === 3) {
          entered.resolve();
          await released.promise;
        }
        return { threadId, turn };
      },
      range(_turnId, from) {
        return Promise.resolve({
          streamId: "native",
          from,
          next: 1,
          text: "Already arrived",
          lastTextId: "text",
          reset: true,
        });
      },
    });
    const lease = await output.createLease({ workspaceId, threadId, actorId: workspaceId });
    const stream = await output.open({
      workspaceId,
      threadId,
      connectionId: randomUUID().replaceAll("-", ""),
      ticket: lease.ticket,
    });
    const reader = stream.getReader();
    t.after(async () => {
      released.resolve();
      await reader.cancel();
    });
    await entered.promise;
    admitted = true;
    output.wake();
    released.resolve();
    const result = await reader.read();
    const frame = assistantOutputV2FrameSchema.parse(
      JSON.parse(new TextDecoder().decode(result.value)),
    );
    assert.ok(frame.type === "reset");
    assert.equal(frame.text, "Already arrived");
    assert.equal(authorizations, 5, "the new admission is checked again before delivery");
  },
);

void test(
  "v2 explicit reset replaces native output and duplicate applied ACKs remain harmless",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t);
    await worker.request("/start");
    await worker.modelStarted;
    worker.send({ content: "Replay this" });
    const socket = await worker.openSocket();
    t.after(() => socket.cancel());
    let first = await socket.next();
    while (first && first.type !== "terminal" && !first.text) {
      socket.acknowledge(first);
      first = await socket.next();
    }
    assert.ok(first && first.type !== "terminal");
    assert.equal(first.text, "Replay this");
    socket.acknowledge(first);
    socket.acknowledge(first);
    socket.control({ type: "resume" });
    const reset = await socket.next();
    assert.ok(reset && reset.type === "reset");
    assert.equal(reset.text, "Replay this");
    assert.equal(reset.from, 0);
    assert.equal(reset.streamId, first.streamId);
    socket.acknowledge(reset);
    worker.send({ content: " once" });
    const delta = await socket.next();
    assert.ok(delta && delta.type === "delta");
    assert.equal(delta.text, " once");
    assert.equal(delta.from, reset.next);
    socket.acknowledge(delta);
    worker.finish();
    await worker.published;
    assert.equal(worker.counts().modelCalls, 1);
  },
);

for (const change of ["revoked", "failed"] as const) {
  void test(
    `v2 ${change} during native read fences the provisional frame at delivery`,
    { timeout: 15_000 },
    async (t) => {
      const worker = fixture(t);
      worker.setOutage(true);
      await worker.request("/start");
      await worker.modelStarted;
      worker.send({ content: "Must not escape the authority check" });
      worker.finish();
      await worker.attemptedPublication;
      worker.changeAtOutputBoundary(change);
      const socket = await worker.openSocket();
      t.after(() => socket.cancel());
      if (change === "revoked") {
        await socket.closed;
        assert.deepEqual(socket.received, []);
      } else {
        assert.deepEqual(await socket.next(), { type: "terminal", turnId, status: "failed" });
        assert.equal(socket.received.length, 1);
      }
      assert.equal(worker.counts().modelCalls, 1);
    },
  );
}

void test(
  "v2 socket rejects changed connection identity, unknown controls and invalid renewal capabilities",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t);
    for (const control of [
      { type: "resume", connectionId: "f".repeat(32) },
      { type: "cf_agent_chat_request", id: "forbidden-submission" },
      { type: "reauth", ticket: "b".repeat(64) },
    ]) {
      const socket = await worker.openSocket();
      socket.control(control);
      assert.equal(await socket.closed, 1008);
      assert.deepEqual(socket.received, []);
    }
    assert.equal(worker.counts().modelCalls, 0);
    assert.equal(worker.counts().admissions, 0);
  },
);

void test(
  "late source rejection emits failed SQL status, never saved success",
  { timeout: 20_000 },
  async (t) => {
    const worker = fixture(t, { rejectPublication: true });
    const output = await worker.open();
    await worker.request("/start");
    await worker.modelStarted;
    worker.send({ content: "Provisional answer" });
    let snapshot = await output.next();
    // Native submission may expose its initial empty text before the first delta.
    // The output protocol emits changed snapshots, so only one empty frame is valid.
    if (snapshot?.type === "snapshot" && snapshot.text === "") {
      assert.deepEqual(snapshot, { type: "snapshot", turnId, text: "" });
      snapshot = await output.next();
    }
    assert.deepEqual(snapshot, { type: "snapshot", turnId, text: "Provisional answer" });
    worker.finish();
    await worker.published;
    assert.deepEqual(await output.next(), { type: "terminal", turnId, status: "failed" });
    assert.equal(await output.next(), null);
    const reconnect = await worker.open();
    assert.deepEqual(await reconnect.next(), { type: "terminal", turnId, status: "failed" });
    assert.equal(worker.counts().modelCalls, 1);
    assert.equal(worker.counts().completionCalls, 1);
  },
);

void test(
  "native cutover remains provisional during SQL outage and exports through the existing retry",
  { timeout: 20_000 },
  async (t) => {
    const worker = fixture(t);
    worker.setOutage(true);
    await worker.request("/start");
    await worker.modelStarted;
    worker.send({ content: "Unsaved reply" });
    worker.finish();
    await worker.attemptedPublication;
    const output = await worker.open();
    assert.deepEqual(await output.next(), { type: "snapshot", turnId, text: "Unsaved reply" });
    worker.setOutage(false);
    await worker.request("/export");
    await worker.published;
    assert.deepEqual(await output.next(), { type: "terminal", turnId, status: "succeeded" });
    assert.equal(worker.counts().modelCalls, 1);
  },
);

for (const change of ["changeActor", "revoke"] as const) {
  void test(
    `${change} closes an active reader before its next output batch`,
    { timeout: 20_000 },
    async (t) => {
      const worker = fixture(t);
      const output = await worker.open();
      await worker.request("/start");
      await worker.modelStarted;
      worker.send({ content: "Allowed" });
      let snapshot = await output.next();
      // The initial native submission can publish its empty accumulator before
      // the first model delta is reflected in the output stream.
      if (snapshot?.type === "snapshot" && snapshot.text === "") {
        assert.deepEqual(snapshot, { type: "snapshot", turnId, text: "" });
        snapshot = await output.next();
      }
      assert.deepEqual(snapshot, { type: "snapshot", turnId, text: "Allowed" });
      worker[change]();
      worker.send({ content: " must not be delivered" });
      assert.equal(await output.next(), null);
      worker.finish();
      assert.equal(worker.counts().modelCalls, 1);
    },
  );
}

void test(
  "pre-submission cancellation emits only persisted cancellation",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t);
    const output = await worker.open();
    await worker.request("/cancel");
    assert.deepEqual(await output.next(), { type: "terminal", turnId, status: "cancelled" });
    assert.equal(await output.next(), null);
    assert.equal(worker.counts().modelCalls, 0);
  },
);

void test(
  "installed native segment decoder filters raw tool/reasoning payloads and bounds text",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t);
    const decoded = await worker.request("/codec");
    assert.equal(decoded.status, 200);
    assert.deepEqual(await decoded.json(), { text: "First\nSecond", boundedLength: 64_000 });
    assert.equal(worker.counts().modelCalls, 0);
  },
);

void test(
  "idle authorization revocation closes without waiting for model output or lease expiry",
  { timeout: 12_000 },
  async (t) => {
    const worker = fixture(t);
    const output = await worker.open();
    await worker.firstOutputCheck;
    worker.revoke();
    assert.equal(await output.next(), null);
    assert.equal(worker.counts().modelCalls, 0);
  },
);

void test(
  "idle expiry closes at the 30-second lease deadline and expires unused tickets",
  { timeout: 40_000 },
  async (t) => {
    const worker = fixture(t);
    const unused = await worker.lease();
    const lease = await worker.lease();
    const output = await worker.open(lease.ticket);
    assert.equal(await output.next(), null);
    assert.ok(Date.now() >= Date.parse(lease.expiresAt) - 100);
    assert.equal((await worker.request("/output", { ticket: unused.ticket })).status, 403);
    assert.equal(worker.counts().modelCalls, 0);
    assert.ok(worker.counts().executionCalls < 15, "idle authorization must not rapidly poll SQL");
  },
);
