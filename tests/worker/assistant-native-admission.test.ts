import assert from "node:assert/strict";
import { builtinModules } from "node:module";
import { before, test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";
import { Miniflare, Response, type Request } from "miniflare";
import { z } from "zod";

import { assistantPolicySchema } from "../../src/config/assistant";
import {
  assistantSendReceiptSchema,
  assistantTurnSchema,
  sendAssistantTurnSchema,
  type AssistantSendReceipt,
} from "../../src/contracts/assistant";
import {
  assistantRejectedAdmissionSchema,
  type AdmissionExportRejectionReason,
} from "../../src/contracts/assistant/admission";
import {
  assistantOutputFrameSchema,
  assistantOutputLeaseSchema,
} from "../../src/contracts/assistant/output";

const workspaceId = "10000000-0000-4000-8000-000000000001";
const threadId = "10000000-0000-4000-8000-000000000002";
const turnId = "10000000-0000-4000-8000-000000000003";
const actorId = "10000000-0000-4000-8000-000000000004";
const workerName = "assistant-native-admission-test";
const policy = assistantPolicySchema.parse({
  version: "assistant-v1",
  skillVersion: "assistant-skills-v6",
  model: "@cf/fixture/local-only",
  budgetId: "10000000-0000-4000-8000-000000000005",
  rateVersionId: "10000000-0000-4000-8000-000000000006",
  timeoutMs: 10_000,
});
const command = { workspaceId, threadId, turnId, actorId, text: "Hello!", policy };
const nativeHistoryPolicy = assistantPolicySchema.parse({
  ...policy,
  skillVersion: "assistant-skills-v7",
  maxHistoryMessages: 20,
});
const timestamp = new Date(0).toISOString();
const thread = {
  id: threadId,
  noteId: null,
  title: "Native admission",
  createdAt: timestamp,
  updatedAt: timestamp,
};
let script: string;

before(async () => {
  const result = await build({
    absWorkingDir: fileURLToPath(new URL("../../", import.meta.url)),
    entryPoints: ["tests/worker/assistant-native-admission.fixture.ts"],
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

const inspectionSchema = z.object({
  instanceId: z.string(),
  state: z.object({
    active: z
      .object({
        turnId: z.string(),
        requestId: z.string().nullable(),
        requestedSteps: z.array(z.number()),
        cancelled: z.boolean(),
        pending: z.unknown().nullable(),
        admission: z.object({ exported: z.boolean(), receipt: assistantSendReceiptSchema }),
      })
      .nullable(),
  }),
  submissions: z.array(z.object({ submissionId: z.string(), status: z.string() })),
  receipts: z.array(z.object({ requestId: z.string(), turnId: z.string() })),
  skippedTerminalHooks: z.number(),
});

const admissionResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), receipt: assistantSendReceiptSchema }),
  z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
]);
const rejectionPageSchema = z.object({
  items: z.array(assistantRejectedAdmissionSchema),
  nextCursor: z.string().nullable(),
});

async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  const timeout = Symbol("timeout");
  const result = await Promise.race([promise, setTimeout(2500, timeout, { ref: false })]);
  assert.notEqual(result, timeout, `${label} must not await the held SQL/provider boundary`);

  return result as T;
}

function fixture(
  t: TestContext,
  options: {
    holdExport?: boolean;
    exportOutage?: boolean;
    holdNativeReceipt?: boolean;
    holdPrepare?: boolean;
    beforeSubmitFailure?: boolean;
    afterSubmitFailure?: boolean;
    skipTerminalHooks?: boolean;
    exportRejection?: AdmissionExportRejectionReason;
    holdCompletion?: boolean;
    holdHistory?: boolean;
    holdHistoryReads?: number[];
    historyFailure?: boolean;
    publicationReceipt?: boolean;
    loseCompletionAck?: boolean;
    publicationGap?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const unexpected: string[] = [];
  const models: unknown[] = [];
  const completions: unknown[] = [];
  const exports: unknown[] = [];
  const modelStarted = Promise.withResolvers<void>();
  const exportStarted = Promise.withResolvers<void>();
  const receiptStored = Promise.withResolvers<void>();
  const prepareStarted = Promise.withResolvers<void>();
  const releasePrepare = Promise.withResolvers<void>();
  const releaseExport = Promise.withResolvers<void>();
  const releaseReceipt = Promise.withResolvers<void>();
  const completionStarted = Promise.withResolvers<void>();
  const releaseCompletion = Promise.withResolvers<void>();
  const historyStarted = Promise.withResolvers<void>();
  const historyFinished = Promise.withResolvers<void>();
  const releaseHistory = Promise.withResolvers<void>();
  const historyReadSignals = new Map<number, PromiseWithResolvers<void>>();
  const historyFinishSignals = new Map<number, PromiseWithResolvers<void>>();
  const historyReadGates = new Map<number, PromiseWithResolvers<void>>();
  for (const readNumber of options.holdHistoryReads ?? []) {
    historyReadGates.set(readNumber, Promise.withResolvers<void>());
    historyReadSignals.set(readNumber, Promise.withResolvers<void>());
    historyFinishSignals.set(readNumber, Promise.withResolvers<void>());
  }
  const savedAdmissions = new Map<string, AssistantSendReceipt>();
  const outputReaders: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
  let exportOutage = options.exportOutage ?? false;
  let loseCompletionAck = options.loseCompletionAck ?? false;
  let exportRejection = options.exportRejection;
  let beforeSubmitFailure = options.beforeSubmitFailure ?? false;
  let afterSubmitFailure = options.afterSubmitFailure ?? false;
  let revoked = false;
  let historyFailure = options.historyFailure ?? false;
  let historicalTailChanged = false;
  const historyReads: Array<{ threadId: string; limit: number }> = [];
  const historyByThread = new Map<
    string,
    import("../../src/contracts/assistant").AssistantMessage[]
  >();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  if (!options.holdExport) releaseExport.resolve();
  if (!options.holdNativeReceipt) releaseReceipt.resolve();
  if (!options.holdPrepare) releasePrepare.resolve();
  if (!options.holdCompletion) releaseCompletion.resolve();
  if (!options.holdHistory) releaseHistory.resolve();

  function savedTurn(id: unknown) {
    const saved = savedAdmissions.get(z.uuid().parse(id));
    assert.ok(saved, "SQL terminal operations require the admitted projection.");

    return saved;
  }

  async function outbound(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== "https://assistant-service.test" || request.method !== "POST") {
      unexpected.push(request.url);

      return new Response("Unexpected outbound request", { status: 502 });
    }
    const args = z.array(z.unknown()).parse(await request.json());
    calls.push(url.pathname);
    switch (url.pathname) {
      case "/prepareAdmission": {
        prepareStarted.resolve();
        await releasePrepare.promise;
        if (revoked) return new Response("Revoked", { status: 403 });
        const input = sendAssistantTurnSchema.parse(args[1]);
        if (historicalTailChanged) {
          const rows = historyByThread.get(input.threadId) ?? [];
          const tail = rows.at(-1);
          if (tail)
            rows[rows.length - 1] = {
              ...tail,
              id: "10000000-0000-4000-8000-000000000010",
              text: "Changed by another writer.",
            };
          historyByThread.set(input.threadId, rows);
          historicalTailChanged = false;
        }
        const existing = savedAdmissions.get(input.turnId);
        if (
          existing &&
          (existing.threadId !== input.threadId || existing.userMessage.text !== input.text)
        ) {
          return new Response("Command reused", {
            status: 409,
            headers: { "x-fixture-workspace-code": "command_reused" },
          });
        }

        return Response.json({
          thread: { ...thread, id: input.threadId },
          existing: existing ? { ...existing, replayed: true } : null,
          acceptanceSequence: (historyByThread.get(input.threadId)?.length ?? 0) + 1,
          previousMessageId: historyByThread.get(input.threadId)?.at(-1)?.id ?? null,
          userMessageId: input.turnId,
        });
      }
      case "/authorizeThread":
        return revoked ? new Response("Revoked", { status: 403 }) : Response.json(null);
      case "/exportAdmission": {
        exports.push(args);
        exportStarted.resolve();
        await releaseExport.promise;
        if (exportOutage) return new Response("Projection unavailable", { status: 503 });
        if (exportRejection) {
          return new Response("Projection permanently rejected", {
            status: 409,
            headers: { "x-fixture-admission-rejection": exportRejection },
          });
        }
        const receipt = assistantSendReceiptSchema.parse(args[1]);
        if (!savedAdmissions.has(receipt.id)) savedAdmissions.set(receipt.id, receipt);

        return Response.json(savedTurn(receipt.id));
      }
      case "/beforeNativeSubmit":
        if (beforeSubmitFailure) {
          beforeSubmitFailure = false;
          return new Response("Before native submission interruption", { status: 503 });
        }

        return Response.json(null);
      case "/afterNativeSubmit":
        if (afterSubmitFailure) {
          afterSubmitFailure = false;
          return new Response("Lost native submission acknowledgement", { status: 503 });
        }

        return Response.json(null);
      case "/nativeReceiptStored":
        receiptStored.resolve();
        await releaseReceipt.promise;

        return Response.json(null);
      case "/history": {
        const requestedThreadId = String(args[1]);
        const limit = Number(args[2]);
        const readNumber = historyReads.length + 1;
        // Freeze the MVCC result before delaying delivery to exercise stale
        // response fencing rather than merely delaying query execution.
        const rows = [...(historyByThread.get(requestedThreadId) ?? [])];
        historyReads.push({ threadId: requestedThreadId, limit });
        historyReadSignals.get(readNumber)?.resolve();
        historyStarted.resolve();
        await Promise.all([
          ...(options.holdHistory ? [releaseHistory.promise] : []),
          ...(historyReadGates.has(readNumber) ? [historyReadGates.get(readNumber)!.promise] : []),
        ]);
        if (historyFailure) {
          historyFinishSignals.get(readNumber)?.resolve();
          historyFinished.resolve();
          return new Response("History unavailable", { status: 503 });
        }
        historyFinishSignals.get(readNumber)?.resolve();
        historyFinished.resolve();
        const before =
          args[3] === undefined || args[3] === null ? rows.length + 1 : Number(args[3]);
        return Response.json(rows.slice(0, before - 1).slice(-limit));
      }
      case "/researchCommandAcknowledgements":
        return Response.json([]);
      case "/model":
        models.push(args[0]);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              modelStarted.resolve();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      case "/isCancelled":
        return Response.json(savedTurn(args[1]).status === "cancelled");
      case "/cancelTurn": {
        const saved = savedTurn(args[1]);
        if (["queued", "running"].includes(saved.status)) saved.status = "cancelled";
        return Response.json(saved);
      }
      case "/completeTurn": {
        completions.push(args[2]);
        const saved = savedTurn(args[1]);
        if (saved.status !== "cancelled") saved.status = "succeeded";
        const completion = args[2] as { text: string };
        const receipt = savedAdmissions.get(saved.id);
        assert.ok(receipt);
        const rows = historyByThread.get(receipt.threadId) ?? [];
        if (!rows.some((row) => row.turnId === saved.id && row.role === "assistant")) {
          rows.push(receipt.userMessage);
          rows.push({
            id: `10000000-0000-4000-8000-${String(rows.length + 1).padStart(12, "0")}`,
            threadId: receipt.threadId,
            turnId: saved.id,
            role: "assistant",
            text: completion.text,
            tools: [],
            sources: [],
            createdAt: new Date(Date.parse(timestamp) + rows.length + 1).toISOString(),
          });
        }
        historyByThread.set(receipt.threadId, rows);
        // Simulate a committed SQL completion whose acknowledgement is delayed.
        completionStarted.resolve();
        await releaseCompletion.promise;
        if (loseCompletionAck) {
          loseCompletionAck = false;
          return new Response("Lost committed publication acknowledgement", { status: 503 });
        }
        if (options.publicationReceipt) {
          const replyIndex = rows.findIndex(
            (row) => row.turnId === saved.id && row.role === "assistant",
          );
          return Response.json({
            ...saved,
            publication: {
              workspaceId,
              actorId,
              userMessage: receipt.userMessage,
              message: rows[replyIndex],
              acceptanceSequence: receipt.acceptanceSequence,
              sequence:
                replyIndex + 1 + Number(options.publicationGap === true && saved.id === turnId),
              predecessorSequence: receipt.acceptanceSequence - 1,
              predecessorMessageId: receipt.previousMessageId,
            },
          });
        }
        return Response.json(null);
      }
      case "/failTurn": {
        const saved = savedTurn(args[1]);
        if (["queued", "running"].includes(saved.status)) {
          saved.status = z.enum(["failed", "interrupted"]).parse(args[2]);
        }
        return Response.json(null);
      }
      // Execution, beginTurn and admitModelRequest deliberately have no fixture
      // implementation: the native path must never consult these SQL gates.
      default:
        unexpected.push(url.pathname);
        return new Response("Unexpected service operation", { status: 502 });
    }
  }

  const runtimeOptions = {
    host: "127.0.0.1",
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: workerName,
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
            FIXTURE_SKIP_TERMINAL_HOOKS: {
              type: "text",
              value: String(options.skipTerminalHooks ?? false),
            },
            ASSISTANT_AGENT: {
              type: "durable-object",
              worker: workerName,
              exportName: "AssistantAgent",
            },
          },
        },
        dev: { outboundService: { type: "fetcher", handler: outbound } },
      },
    ],
  } satisfies ConstructorParameters<typeof Miniflare>[0];
  const mf = new Miniflare(runtimeOptions);
  t.after(async () => {
    releaseExport.resolve();
    releaseReceipt.resolve();
    releasePrepare.resolve();
    releaseCompletion.resolve();
    for (const reader of outputReaders) await reader.cancel();
    await mf.dispose();
    assert.deepEqual(unexpected, []);
  });

  async function request(path: string, body?: unknown, extra: Record<string, string> = {}) {
    const query = new URLSearchParams({ workspaceId, threadId, turnId, actorId, ...extra });

    return mf.dispatchFetch(`https://fixture.test${path}?${query.toString()}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function dispatch(
    path: string,
    body?: unknown,
    expectedStatus = 200,
    scope: Record<string, string> = {},
  ) {
    const response = await request(path, body, scope);
    const result: unknown = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(result));

    return result;
  }

  const inspect = async (scope: Record<string, string> = {}) =>
    inspectionSchema.parse(await dispatch("/inspect", undefined, 200, scope));

  async function until(predicate: (state: z.infer<typeof inspectionSchema>) => boolean) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = await inspect();
      if (predicate(state)) return state;
      await setTimeout(20);
    }
    assert.fail("Native assistant did not reach the expected durable state.");
  }

  function send(text: string) {
    assert.ok(controller);
    controller.enqueue(
      new TextEncoder().encode(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: text }, finish_reason: null }],
        })}\n\n`,
      ),
    );
  }

  function finish() {
    assert.ok(controller);
    controller.enqueue(
      new TextEncoder().encode(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
          `data: ${JSON.stringify({ response: "", usage: { prompt_tokens: 30, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`,
      ),
    );
    controller.close();
    controller = undefined;
  }

  async function openOutput() {
    const lease = assistantOutputLeaseSchema.parse(await dispatch("/lease"));
    const response = await request("/output", undefined, { ticket: lease.ticket });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.getReader();
    outputReaders.push(reader);
    const decoder = new TextDecoder();
    let buffer = "";

    return async () => {
      while (!buffer.includes("\n")) {
        const result = await reader.read();
        assert.equal(result.done, false);
        const value: unknown = result.value;
        assert.ok(value instanceof Uint8Array);
        buffer += decoder.decode(value, { stream: true });
      }
      const boundary = buffer.indexOf("\n");
      const line = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 1);

      return assistantOutputFrameSchema.parse(JSON.parse(line));
    };
  }

  return {
    dispatch,
    inspect,
    until,
    openOutput,
    send,
    finish,
    calls,
    models,
    completions,
    historyReads,
    historyStarted: historyStarted.promise,
    historyFinished: historyFinished.promise,
    historyRead: (readNumber: number) => {
      let signal = historyReadSignals.get(readNumber);
      if (!signal) {
        signal = Promise.withResolvers<void>();
        historyReadSignals.set(readNumber, signal);
        if (historyReads.length >= readNumber) signal.resolve();
      }
      return signal.promise;
    },
    historyReadFinished: (readNumber: number) => {
      let signal = historyFinishSignals.get(readNumber);
      if (!signal) {
        signal = Promise.withResolvers<void>();
        historyFinishSignals.set(readNumber, signal);
        if (historyReads.length >= readNumber && !historyReadGates.has(readNumber)) {
          signal.resolve();
        }
      }
      return signal.promise;
    },
    armContextSnapshot: () => dispatch("/arm-context-snapshot"),
    waitContextSnapshot: () =>
      dispatch("/wait-context-snapshot").then((value) =>
        z
          .object({
            version: z.literal(2),
            actorId: z.string(),
            threadId: z.string(),
            throughMessageId: z.string().nullable(),
            messages: z.array(z.object({ id: z.string(), text: z.string() })),
          })
          .parse(value),
      ),
    releaseHistoryRead: (readNumber: number) => {
      historyReadGates.get(readNumber)?.resolve();
    },
    releaseHistory: () => releaseHistory.resolve(),
    failHistory: () => {
      historyFailure = true;
    },
    restoreHistory: () => {
      historyFailure = false;
    },
    changeHistoricalTail: () => {
      historicalTailChanged = true;
    },
    exports,
    savedAdmissions,
    modelStarted: modelStarted.promise,
    exportStarted: exportStarted.promise,
    receiptStored: receiptStored.promise,
    prepareStarted: prepareStarted.promise,
    completionStarted: completionStarted.promise,
    releaseExport: () => releaseExport.resolve(),
    releaseReceipt: () => releaseReceipt.resolve(),
    releasePrepare: () => releasePrepare.resolve(),
    releaseCompletion: () => releaseCompletion.resolve(),
    restoreExport: () => {
      exportOutage = false;
      exportRejection = undefined;
    },
    revoke: () => {
      revoked = true;
    },
    restart: () =>
      mf.unsafeEvictDurableObject(workerName, "AssistantAgent", {
        name: `assistant-${workspaceId}-${threadId}`,
      }),
    reloadRuntime: () =>
      mf.setOptions({
        ...runtimeOptions,
        workers: runtimeOptions.workers.map((worker) => ({
          ...worker,
          config: {
            ...worker.config,
            env: {
              ...worker.config.env,
              FIXTURE_RESTART: { type: "text" as const, value: crypto.randomUUID() },
            },
          },
        })),
      }),
  };
}

void test(
  "v7 malformed and scope-mismatched snapshots fall back to authorized history",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t);
    const firstCommand = { ...command, policy: nativeHistoryPolicy };
    await worker.dispatch("/accept", firstCommand);
    await bounded(worker.modelStarted, "first model");
    worker.send("History survives bad snapshots.");
    await worker.armContextSnapshot();
    worker.finish();
    await worker.until((state) => state.state.active === null);
    await bounded(worker.waitContextSnapshot(), "initial persisted snapshot");

    await worker.dispatch("/mutate-context", { action: "actor-mismatch" });
    const secondCommand = {
      ...firstCommand,
      turnId: "10000000-0000-4000-8000-000000000008",
      text: "Different scoped reader.",
    };
    await worker.armContextSnapshot();
    await worker.dispatch("/accept", secondCommand);
    await bounded(worker.historyRead(2), "scope-mismatch history fallback");
    await worker.until(() => worker.models.length === 2);
    assert.match(JSON.stringify(worker.models[1]), /History survives bad snapshots\./);
    await bounded(worker.waitContextSnapshot(), "persisted scope fallback snapshot");
    worker.send("Second response.");
    await worker.armContextSnapshot();
    worker.finish();
    await worker.until((state) => state.state.active === null);
    await bounded(worker.waitContextSnapshot(), "persisted latest-tail snapshot");

    await worker.dispatch("/mutate-context", { action: "corrupt" });
    const thirdCommand = {
      ...secondCommand,
      turnId: "10000000-0000-4000-8000-000000000009",
      text: "Corrupt snapshot reader.",
    };
    await worker.armContextSnapshot();
    await worker.dispatch("/accept", thirdCommand);
    await bounded(worker.historyRead(3), "corrupt snapshot history fallback");
    await worker.until(() => worker.models.length === 3);
    assert.match(JSON.stringify(worker.models[2]), /Second response\./);
    await bounded(worker.waitContextSnapshot(), "persisted corruption fallback");
    worker.send("Third response.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
  },
);

void test(
  "v7 background history failure does not block retirement and the next turn can cold-read",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { historyFailure: true });
    const firstCommand = { ...command, policy: nativeHistoryPolicy };
    await worker.dispatch("/accept", firstCommand);
    await bounded(worker.modelStarted, "first model");
    worker.send("Published before failed refresh.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
    await bounded(worker.historyFinished, "failed background refresh");
    worker.restoreHistory();

    const next = worker.dispatch("/accept", {
      ...firstCommand,
      turnId: "10000000-0000-4000-8000-000000000008",
      text: "Reload history now.",
    });
    await bounded(next, "cold-read admission");
    await worker.until(() => worker.models.length === 2);
    assert.equal(worker.historyReads.length, 2);
    worker.send("Done.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
  },
);

void test(
  "v7 refresh failure and hold never retain the terminal turn; a cold next turn may read history",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { holdHistory: true });
    const firstCommand = { ...command, policy: nativeHistoryPolicy };
    await worker.dispatch("/accept", firstCommand);
    await bounded(worker.modelStarted, "first model");
    worker.send("Terminal despite history.");
    worker.finish();
    await bounded(worker.historyStarted, "held background refresh");
    assert.equal((await worker.inspect()).state.active, null);
    const nextCommand = {
      ...firstCommand,
      turnId: "10000000-0000-4000-8000-000000000008",
      text: "Cold history turn.",
    };
    const next = worker.dispatch("/accept", nextCommand);
    await bounded(worker.historyStarted, "cold history read");
    worker.releaseHistory();
    await bounded(next, "next turn admission");
    await worker.until(() => worker.models.length === 2);
    worker.send("Completed.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
  },
);

void test(
  "v7 warm cache never bypasses live thread authorization",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t);
    const firstCommand = { ...command, policy: nativeHistoryPolicy };
    await worker.dispatch("/accept", firstCommand);
    await bounded(worker.modelStarted, "first model");
    worker.send("Authorized answer.");
    await worker.armContextSnapshot();
    worker.finish();
    await worker.until((state) => state.state.active === null);
    await bounded(worker.waitContextSnapshot(), "persisted authorized snapshot");
    worker.revoke();
    const next = await worker.dispatch(
      "/accept",
      {
        ...firstCommand,
        turnId: "10000000-0000-4000-8000-000000000008",
        text: "Must reject.",
      },
      500,
    );
    assert.match(JSON.stringify(next), /revoked|forbidden/i);
    assert.equal(worker.models.length, 1);
  },
);

void test(
  "a publication sequence gap refills SQL without blocking retirement and its late refill cannot overwrite a newer cache",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, {
      publicationReceipt: true,
      publicationGap: true,
      holdHistoryReads: [1],
    });
    const firstCommand = { ...command, policy: nativeHistoryPolicy };
    await worker.dispatch("/accept", firstCommand);
    await bounded(worker.modelStarted, "first model");
    worker.send("First committed answer.");
    worker.finish();
    await bounded(worker.historyRead(1), "gap fallback");
    assert.equal((await worker.inspect()).state.active, null);
    await worker.dispatch("/accept", {
      ...firstCommand,
      turnId: "10000000-0000-4000-8000-000000000008",
      text: "Continue while old refill is held.",
    });
    await worker.until(() => worker.models.length === 2);
    assert.equal(worker.historyReads.length, 2);
    worker.send("Newer committed answer.");
    await worker.armContextSnapshot();
    worker.finish();
    await worker.until((state) => state.state.active === null);
    const snapshot = await bounded(worker.waitContextSnapshot(), "newer contiguous append");
    assert.equal(snapshot.messages.at(-1)?.text, "Newer committed answer.");
    worker.releaseHistoryRead(1);
    await bounded(worker.historyReadFinished(1), "late fallback result");
    worker.failHistory();
    await worker.dispatch("/accept", {
      ...firstCommand,
      turnId: "10000000-0000-4000-8000-000000000009",
      text: "Use the newest cached history.",
    });
    await worker.until(() => worker.models.length === 3);
    assert.match(JSON.stringify(worker.models[2]), /Newer committed answer\./);
    assert.equal(worker.historyReads.length, 2);
    worker.send("Done.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
  },
);

void test(
  "a completed fallback refills continuity once, then later completions append without repeated SQL history",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { publicationReceipt: true, publicationGap: true });
    const firstCommand = { ...command, policy: nativeHistoryPolicy };
    await worker.dispatch("/accept", firstCommand);
    await bounded(worker.modelStarted, "first model");
    worker.send("First canonical answer.");
    await worker.armContextSnapshot();
    worker.finish();
    await worker.until((state) => state.state.active === null);
    await bounded(worker.waitContextSnapshot(), "completed fallback snapshot");
    assert.equal(worker.historyReads.length, 1);

    for (const [index, nextTurnId] of [
      "10000000-0000-4000-8000-000000000008",
      "10000000-0000-4000-8000-000000000009",
    ].entries()) {
      await worker.dispatch("/accept", {
        ...firstCommand,
        turnId: nextTurnId,
        text: `Continue ${index + 1}.`,
      });
      await worker.until(() => worker.models.length === index + 2);
      assert.equal(
        worker.historyReads.length,
        2,
        "Only the first post-fallback preparation reloads",
      );
      worker.send(`Contiguous answer ${index + 1}.`);
      await worker.armContextSnapshot();
      worker.finish();
      await worker.until((state) => state.state.active === null);
      const snapshot = await bounded(worker.waitContextSnapshot(), "contiguous cache append");
      assert.equal(snapshot.messages.at(-1)?.text, `Contiguous answer ${index + 1}.`);
      assert.equal(worker.historyReads.length, 2);
    }
  },
);

for (const loseCompletionAck of [false, true]) {
  void test(
    `canonical publication ${loseCompletionAck ? "replays a lost ACK" : "commits"} and appends warm history without SQL refresh`,
    { timeout: 15_000 },
    async (t) => {
      const worker = fixture(t, { publicationReceipt: true, loseCompletionAck });
      const firstCommand = { ...command, policy: nativeHistoryPolicy };
      await worker.dispatch("/accept", firstCommand);
      await bounded(worker.modelStarted, "first model");
      worker.send("Canonical committed answer.");
      await worker.armContextSnapshot();
      worker.finish();
      if (loseCompletionAck) {
        await worker.until(() => worker.completions.length === 1);
        await worker.dispatch("/reconcile");
      }
      await worker.until((state) => state.state.active === null);
      const snapshot = await bounded(worker.waitContextSnapshot(), "canonical cache append");
      assert.equal(
        snapshot.messages.filter((message) => message.text === "Canonical committed answer.")
          .length,
        1,
      );
      assert.equal(worker.historyReads.length, 0);
      assert.equal(worker.completions.length, loseCompletionAck ? 2 : 1);
      assert.equal(worker.models.length, 1);
      await worker.restart();
      worker.failHistory();
      await worker.dispatch("/accept", {
        ...firstCommand,
        turnId: "10000000-0000-4000-8000-000000000008",
        text: "Continue after restart.",
      });
      await worker.until(() => worker.models.length === 2);
      assert.match(JSON.stringify(worker.models[1]), /Canonical committed answer\./);
      assert.equal(worker.historyReads.length, 0);
      worker.send("Second canonical answer.");
      await worker.armContextSnapshot();
      worker.finish();
      await worker.until((state) => state.state.active === null);
      await bounded(worker.waitContextSnapshot(), "second contiguous append");
      assert.equal(worker.historyReads.length, 0);
    },
  );
}

for (const skillVersion of ["assistant-skills-v7", "assistant-skills-v8"] as const) {
  void test(
    `${skillVersion} warm thread history carries the completed answer into the next model request without SQL history`,
    { timeout: 15_000 },
    async (t) => {
      const worker = fixture(t, { publicationReceipt: true });
      const firstCommand = { ...command, policy: { ...nativeHistoryPolicy, skillVersion } };
      await worker.dispatch("/accept", firstCommand);
      await bounded(worker.modelStarted, "first model");
      worker.send("First exact answer.");
      await worker.armContextSnapshot();
      worker.finish();
      await worker.until((state) => state.state.active === null);
      const snapshot = await bounded(worker.waitContextSnapshot(), "persisted warm snapshot");
      assert.equal(snapshot.messages.at(-1)?.text, "First exact answer.");
      worker.failHistory();
      assert.equal(worker.historyReads.length, 0);

      const secondCommand = {
        ...firstCommand,
        turnId: "10000000-0000-4000-8000-000000000008",
        text: "Continue from that.",
      };
      await worker.dispatch("/accept", secondCommand);
      await worker.until(() => worker.models.length === 2);
      const serialized = JSON.stringify(worker.models[1]);
      assert.match(serialized, /First exact answer\./);
      assert.equal(serialized.match(/First exact answer\./g)?.length, 1);
      assert.equal(worker.historyReads.length, 0, "A warm cache must avoid SQL history.");
      worker.send("Second exact answer.");
      worker.finish();
      await worker.until((state) => state.state.active === null);
    },
  );

  void test(
    `${skillVersion} cache survives object eviction and a changed history tail forces a SQL reload`,
    { timeout: 15_000 },
    async (t) => {
      const worker = fixture(t, { publicationReceipt: true });
      const firstCommand = { ...command, policy: { ...nativeHistoryPolicy, skillVersion } };
      await worker.dispatch("/accept", firstCommand);
      await bounded(worker.modelStarted, "first model");
      worker.send("Persisted answer.");
      await worker.armContextSnapshot();
      worker.finish();
      await worker.until((state) => state.state.active === null);
      await bounded(worker.waitContextSnapshot(), "persisted snapshot before eviction");
      await worker.restart();

      const secondCommand = {
        ...firstCommand,
        turnId: "10000000-0000-4000-8000-000000000008",
        text: "Second question.",
      };
      await worker.dispatch("/accept", secondCommand);
      await worker.until(() => worker.models.length === 2);
      assert.match(JSON.stringify(worker.models[1]), /Persisted answer\./);
      worker.send("Second answer.");
      await worker.armContextSnapshot();
      worker.finish();
      await worker.until((state) => state.state.active === null);
      await bounded(worker.waitContextSnapshot(), "persisted second-turn snapshot");

      worker.changeHistoricalTail();
      const thirdCommand = {
        ...firstCommand,
        turnId: "10000000-0000-4000-8000-000000000009",
        text: "Third question.",
      };
      await worker.dispatch("/accept", thirdCommand);
      await worker.until(() => worker.models.length === 3);
      assert.equal(worker.historyReads.length, 1, "A stale tail must reload authorized history.");
      assert.match(JSON.stringify(worker.models[2]), /Changed by another writer\./);
      worker.send("Third answer.");
      worker.finish();
      await worker.until((state) => state.state.active === null);
    },
  );
}

void test(
  "native acceptance and provisional output proceed while SQL projection is held; exact retries do not infer twice",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { holdExport: true });
    // Runtime startup is not part of the held SQL admission-boundary assertion.
    await worker.inspect();
    const receipt = assistantSendReceiptSchema.parse(
      await bounded(worker.dispatch("/accept", command), "accept"),
    );
    assert.equal(receipt.id, turnId);
    assert.equal(receipt.userMessage.text, command.text);
    await bounded(Promise.all([worker.modelStarted, worker.exportStarted]), "model dispatch");
    assert.equal(worker.completions.length, 0);
    assert.equal((await worker.inspect()).state.active?.admission.exported, false);
    const next = await worker.openOutput();
    worker.send("Native provisional text.");
    let frame = await bounded(next(), "provisional output");
    if (frame.type === "snapshot" && frame.text === "")
      frame = await bounded(next(), "text snapshot");
    assert.equal(frame.type, "snapshot");
    if (frame.type === "snapshot") assert.equal(frame.text, "Native provisional text.");
    const replay = assistantSendReceiptSchema.parse(
      await bounded(worker.dispatch("/accept", command), "exact retry"),
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.userMessage.id, receipt.userMessage.id);
    assert.deepEqual(await worker.dispatch("/accept", { ...command, text: "Changed" }, 500), {
      error: "WorkspaceError: Turn ID was used for different inputs",
    });
    await worker.dispatch(
      "/accept",
      { ...command, turnId: "10000000-0000-4000-8000-000000000008" },
      500,
    );
    assert.equal(worker.models.length, 1);
    assert.equal((await worker.inspect()).receipts.length, 1);
    worker.finish();
    await worker.until(
      (state) => state.state.active !== null && state.state.active.pending !== null,
    );
    assert.equal(worker.completions.length, 0);
    worker.releaseExport();
    await worker.until((state) => state.state.active === null);
    assert.equal(worker.completions.length, 1);
    assert.equal(worker.models.length, 1);
    assert.ok(
      !worker.calls.some((call) =>
        ["/execution", "/beginTurn", "/admitModelRequest"].includes(call),
      ),
    );
  },
);

void test(
  "concurrent native commands serialize admission and preserve definite RPC rejection codes",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { holdPrepare: true, holdExport: true });
    // Start workerd before timing admission; compilation under the full suite
    // is not part of the held persistence-boundary assertion.
    await worker.inspect();
    const first = worker.dispatch("/admit", command);
    await bounded(worker.prepareStarted, "admission bootstrap");
    const same = worker.dispatch("/admit", command);
    const different = worker.dispatch("/admit", {
      ...command,
      turnId: "10000000-0000-4000-8000-000000000008",
    });
    worker.releasePrepare();
    const [accepted, replay, busy] = (
      await bounded(Promise.all([first, same, different]), "concurrent admission")
    ).map((result) => admissionResultSchema.parse(result));
    assert.equal(accepted!.ok, true);
    assert.equal(replay!.ok, true);
    if (accepted!.ok && replay!.ok) {
      assert.equal(accepted!.receipt.replayed, false);
      assert.equal(replay!.receipt.replayed, true);
      assert.equal(accepted!.receipt.userMessage.id, replay!.receipt.userMessage.id);
    }
    assert.equal(busy!.ok, false);
    if (!busy!.ok) assert.equal(busy!.code, "conflict");
    const reused = admissionResultSchema.parse(
      await worker.dispatch("/admit", {
        ...command,
        text: "Changed command",
      }),
    );
    assert.equal(reused.ok, false);
    if (!reused.ok) assert.equal(reused.code, "command_reused");
    await bounded(worker.modelStarted, "one model request");
    assert.equal(worker.models.length, 1);
    assert.equal((await worker.inspect()).receipts.length, 1);
    await worker.dispatch("/cancel");
    worker.releaseExport();
    await worker.until((state) => state.state.active === null);
  },
);

void test(
  "Stop returns before SQL projection and reconciliation never duplicates the provider",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { holdExport: true });
    await worker.dispatch("/accept", command);
    await bounded(Promise.all([worker.modelStarted, worker.exportStarted]), "started");
    const cancelled = assistantTurnSchema.parse(await bounded(worker.dispatch("/cancel"), "Stop"));
    assert.equal(cancelled.status, "cancelled");
    const pending = assistantSendReceiptSchema.parse(await worker.dispatch("/pending"));
    assert.equal(pending.status, "cancelled");
    assert.equal(worker.completions.length, 0);
    worker.releaseExport();
    await worker.dispatch("/reconcile");
    await worker.until((state) => state.state.active === null);
    assert.equal(worker.models.length, 1);
    assert.equal(worker.completions.length, 0);
  },
);

void test(
  "durable receipt before missing native submission survives eviction and requeues the same ID",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { beforeSubmitFailure: true, exportOutage: true });
    await worker.dispatch("/accept", command, 500);
    const before = await worker.inspect();
    assert.equal(before.state.active?.turnId, turnId);
    assert.equal(before.submissions.length, 0);
    assert.equal(before.receipts.length, 0);
    await worker.restart();
    const replay = assistantSendReceiptSchema.parse(await worker.dispatch("/accept", command));
    assert.equal(replay.replayed, true);
    await bounded(worker.modelStarted, "recovered native dispatch");
    const recovered = await worker.inspect();
    assert.notEqual(recovered.instanceId, before.instanceId);
    assert.equal(recovered.submissions[0]!.submissionId, turnId);
    assert.equal(recovered.receipts.length, 1);
    assert.equal(worker.models.length, 1);
    worker.send("Recovered exact command.");
    worker.finish();
    await worker.until(
      (state) => state.state.active !== null && state.state.active.pending !== null,
    );
    worker.restoreExport();
    await worker.dispatch("/reconcile");
    await bounded(worker.completionStarted, "reconciled terminal completion");
    assert.equal(worker.completions.length, 1);
    assert.equal(worker.models.length, 1);
  },
);

void test(
  "lost native submit acknowledgement and runtime restart retain request receipt without paid replay",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { afterSubmitFailure: true, exportOutage: true });
    await worker.dispatch("/accept", command, 500);
    await bounded(worker.modelStarted, "first native dispatch");
    const before = await worker.inspect();
    assert.equal(before.receipts.length, 1);
    await worker.reloadRuntime();
    assert.deepEqual(await bounded(worker.dispatch("/recover"), "recovery"), { continue: false });
    const after = await worker.inspect();
    assert.notEqual(after.instanceId, before.instanceId);
    assert.deepEqual(after.receipts, before.receipts);
    await worker.dispatch("/accept", command);
    await worker.dispatch("/reconcile");
    assert.equal(worker.models.length, 1);
    assert.equal(worker.completions.length, 0);
    worker.restoreExport();
    await worker.dispatch("/reconcile");
    await worker.until((state) => state.state.active === null);
    assert.equal(worker.models.length, 1);
  },
);

void test(
  "authorization revoked during local receipt persistence fences the provider",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { holdNativeReceipt: true, exportOutage: true });
    await worker.dispatch("/accept", command);
    await bounded(worker.receiptStored, "native receipt");
    worker.revoke();
    worker.releaseReceipt();
    await worker.until(
      (state) =>
        (state.state.active !== null && state.state.active.pending !== null) ||
        worker.models.length > 0,
    );
    assert.equal(worker.models.length, 0);
    assert.equal((await worker.inspect()).receipts.length, 1, "Uncertain receipt is retained.");
  },
);

void test(
  "completed Think submission repairs a missed terminal hook after restart without new inference",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { skipTerminalHooks: true, exportOutage: true });
    const accepted = assistantSendReceiptSchema.parse(await worker.dispatch("/accept", command));
    await bounded(worker.modelStarted, "model");
    worker.send("Exact durable completed reply.");
    worker.finish();
    const before = await worker.until(
      (state) =>
        state.submissions.some((submission) => submission.status === "completed") &&
        state.skippedTerminalHooks >= 2,
    );
    assert.equal(before.state.active?.pending, null);
    assert.equal(worker.completions.length, 0);
    await worker.reloadRuntime();
    assert.notEqual((await worker.inspect()).instanceId, before.instanceId);
    await worker.dispatch("/enable-terminal-hooks");
    worker.restoreExport();
    const replay = assistantSendReceiptSchema.parse(await worker.dispatch("/accept", command));
    assert.equal(replay.replayed, true);
    assert.equal(replay.userMessage.id, accepted.userMessage.id);
    await worker.until((state) => state.state.active === null);
    assert.deepEqual(worker.completions, [
      {
        text: "Exact durable completed reply.",
        tools: [],
        sources: [],
      },
    ]);
    assert.equal(worker.models.length, 1);
    assert.equal((await worker.inspect()).receipts.length, 1);
  },
);

void test(
  "workspace-wide command claim permits only one thread DO before SQL projection and survives restart",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { exportOutage: true });
    const otherThread = "10000000-0000-4000-8000-000000000009";
    const inputs = [command, { ...command, threadId: otherThread }];
    const results = await Promise.all(
      inputs.map(async (input) =>
        admissionResultSchema.parse(
          await worker.dispatch("/admit", input, 200, { threadId: input.threadId }),
        ),
      ),
    );
    const winnerIndex = results.findIndex((result) => result.ok);
    assert.notEqual(winnerIndex, -1);
    const loserIndex = winnerIndex === 0 ? 1 : 0;
    const loser = results[loserIndex]!;
    assert.equal(loser.ok, false);
    if (!loser.ok) assert.equal(loser.code, "command_reused");
    await bounded(worker.modelStarted, "one workspace-wide provider request");
    assert.equal(worker.models.length, 1);
    assert.equal(worker.savedAdmissions.size, 0);
    const rejectedScope = { threadId: inputs[loserIndex]!.threadId };
    assert.equal((await worker.inspect(rejectedScope)).state.active, null);
    assert.equal((await worker.inspect(rejectedScope)).receipts.length, 0);
    worker.send("Only the winning thread ran.");
    worker.finish();
    const winnerScope = { threadId: inputs[winnerIndex]!.threadId };
    // Reload every DO, including the command-identity registry, while SQL remains unavailable.
    await worker.reloadRuntime();
    const replayedConflict = admissionResultSchema.parse(
      await worker.dispatch("/admit", inputs[loserIndex], 200, rejectedScope),
    );
    assert.equal(replayedConflict.ok, false);
    if (!replayedConflict.ok) assert.equal(replayedConflict.code, "command_reused");
    assert.equal(worker.savedAdmissions.size, 0);
    assert.equal(worker.models.length, 1);
    assert.equal((await worker.inspect(winnerScope)).receipts.length, 1);
  },
);

void test(
  "permanently rejected projection archives the exact receipt, frees admission, and stays replayable after restart",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { holdExport: true, exportRejection: "order_changed" });
    const accepted = assistantSendReceiptSchema.parse(await worker.dispatch("/accept", command));
    await bounded(
      Promise.all([worker.modelStarted, worker.exportStarted]),
      "accepted unprojected work",
    );
    worker.releaseExport();
    await worker.until((state) => state.state.active === null);
    const page = rejectionPageSchema.parse(await worker.dispatch("/rejections"));
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]!.reason, "order_changed");
    assert.equal(page.items[0]!.receipt.id, accepted.id);
    assert.deepEqual(page.items[0]!.receipt.userMessage, accepted.userMessage);
    assert.equal(page.items[0]!.receipt.status, "failed");
    assert.equal(worker.savedAdmissions.size, 0);
    const exportsBeforeReplay = worker.exports.length;
    await worker.reloadRuntime();
    assert.deepEqual(rejectionPageSchema.parse(await worker.dispatch("/rejections")), page);
    const replay = assistantSendReceiptSchema.parse(await worker.dispatch("/accept", command));
    assert.equal(replay.status, "failed");
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.userMessage, accepted.userMessage);
    assert.equal(worker.exports.length, exportsBeforeReplay);
    assert.equal(worker.models.length, 1);
    const reused = admissionResultSchema.parse(
      await worker.dispatch("/admit", { ...command, text: "Changed" }),
    );
    assert.equal(reused.ok, false);
    if (!reused.ok) assert.equal(reused.code, "command_reused");
    worker.restoreExport();
    const nextCommand = {
      ...command,
      turnId: "10000000-0000-4000-8000-000000000008",
      text: "Next turn.",
    };
    const next = assistantSendReceiptSchema.parse(await worker.dispatch("/accept", nextCommand));
    assert.equal(next.id, nextCommand.turnId);
    await worker.until((state) => state.receipts.length === 2 && worker.models.length === 2);
    const historical = assistantSendReceiptSchema.parse(await worker.dispatch("/accept", command));
    assert.equal(historical.status, "failed");
    assert.equal((await worker.inspect()).state.active?.turnId, nextCommand.turnId);
    worker.send("The new turn completes.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
    assert.deepEqual(rejectionPageSchema.parse(await worker.dispatch("/rejections")), page);
    assert.equal(worker.models.length, 2);
  },
);

void test(
  "historical SQL receipt remains replayable while a newer native turn is active",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t);
    await worker.dispatch("/accept", command);
    await bounded(worker.modelStarted, "first model");
    worker.send("First answer.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
    const nextCommand = {
      ...command,
      turnId: "10000000-0000-4000-8000-000000000008",
      text: "Next turn.",
    };
    await worker.dispatch("/accept", nextCommand);
    await worker.until((state) => state.receipts.length === 2 && worker.models.length === 2);
    const old = assistantSendReceiptSchema.parse(await worker.dispatch("/accept", command));
    assert.equal(old.status, "succeeded");
    assert.equal(old.replayed, true);
    assert.equal((await worker.inspect()).state.active?.turnId, nextCommand.turnId);
    assert.equal(worker.models.length, 2);
    worker.send("Second answer.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
  },
);

void test(
  "Stop returns the committed SQL winner when completion acknowledgement is still in flight",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { holdCompletion: true });
    await worker.dispatch("/accept", command);
    await bounded(worker.modelStarted, "model");
    worker.send("Committed answer.");
    worker.finish();
    await bounded(worker.completionStarted, "committed completion");
    assert.equal((await worker.inspect()).state.active?.admission.exported, true);
    const winner = assistantTurnSchema.parse(
      await bounded(worker.dispatch("/cancel"), "winning cancellation result"),
    );
    assert.equal(winner.status, "succeeded");
    assert.equal(worker.savedAdmissions.get(turnId)?.status, "succeeded");
    worker.releaseCompletion();
    await worker.until((state) => state.state.active === null);
    assert.equal(worker.models.length, 1);
    assert.equal(worker.completions.length, 1);
    assert.equal(worker.savedAdmissions.get(turnId)?.status, "succeeded");
  },
);

void test(
  "legacy waitForProjection delays only the acknowledgement while native inference starts",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { holdExport: true });
    let acknowledged = false;
    const acceptance = worker
      .dispatch("/admit", { ...command, waitForProjection: true })
      .then((result) => {
        acknowledged = true;
        return admissionResultSchema.parse(result);
      });
    await bounded(
      Promise.all([worker.modelStarted, worker.exportStarted]),
      "model before legacy acknowledgement",
    );
    assert.equal(acknowledged, false);
    worker.releaseExport();
    const result = await bounded(acceptance, "projected acknowledgement");
    assert.equal(result.ok, true);
    assert.equal(worker.savedAdmissions.size, 1);
    worker.send("Legacy-compatible answer.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
    assert.equal(worker.models.length, 1);
  },
);

void test(
  "a stale recovery callback for A cannot interrupt or persist over the active turn B",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t);
    await worker.dispatch("/accept", command);
    await bounded(worker.modelStarted, "turn A model");
    const first = await worker.inspect();
    const oldRequestId = first.state.active!.requestId!;
    worker.send("Turn A completed.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
    const nextCommand = {
      ...command,
      turnId: "10000000-0000-4000-8000-000000000008",
      text: "Turn B.",
    };
    await worker.dispatch("/accept", nextCommand);
    const before = await worker.until(
      (state) =>
        state.receipts.length === 2 &&
        worker.models.length === 2 &&
        state.state.active?.admission.exported === true,
    );
    assert.notEqual(before.state.active!.requestId, oldRequestId);
    const callCount = worker.calls.length;
    assert.deepEqual(
      await worker.dispatch("/recover-incident", {
        requestId: oldRequestId,
        recoveryRootRequestId: command.turnId,
      }),
      { continue: false, persist: false },
    );
    const after = await worker.inspect();
    assert.deepEqual(after.state.active, before.state.active);
    assert.deepEqual(after.receipts, before.receipts);
    assert.deepEqual(worker.calls.slice(callCount), []);
    worker.send("Turn B survives.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
    assert.deepEqual(
      worker.completions.map((completion) => z.object({ text: z.string() }).parse(completion).text),
      ["Turn A completed.", "Turn B survives."],
    );
    assert.equal(worker.models.length, 2);
  },
);

void test(
  "Stop for archived A returns its rejected receipt while B continues without a SQL cancellation",
  { timeout: 15_000 },
  async (t) => {
    const worker = fixture(t, { holdExport: true, exportRejection: "order_changed" });
    await worker.dispatch("/accept", command);
    await bounded(Promise.all([worker.modelStarted, worker.exportStarted]), "turn A admission");
    worker.releaseExport();
    await worker.until((state) => state.state.active === null);
    const archived = rejectionPageSchema.parse(await worker.dispatch("/rejections")).items[0]!
      .receipt;
    assert.equal(archived.projection, "rejected");
    assert.equal(worker.savedAdmissions.has(command.turnId), false);
    worker.restoreExport();
    const nextCommand = {
      ...command,
      turnId: "10000000-0000-4000-8000-000000000008",
      text: "Turn B.",
    };
    await worker.dispatch("/accept", nextCommand);
    const before = await worker.until(
      (state) =>
        state.receipts.length === 2 &&
        worker.models.length === 2 &&
        state.state.active?.admission.exported === true,
    );
    const cancellations = worker.calls.filter((call) => call === "/cancelTurn").length;
    const callCount = worker.calls.length;
    const stopped = assistantSendReceiptSchema.parse(
      await bounded(worker.dispatch("/cancel"), "archived Stop"),
    );
    assert.deepEqual(stopped, archived);
    assert.equal(stopped.status, "failed");
    assert.equal(stopped.projection, "rejected");
    assert.ok(worker.calls.slice(callCount).includes("/authorizeThread"));
    assert.equal(worker.calls.filter((call) => call === "/cancelTurn").length, cancellations);
    assert.deepEqual((await worker.inspect()).state.active, before.state.active);
    worker.send("Turn B is unaffected.");
    worker.finish();
    await worker.until((state) => state.state.active === null);
    assert.equal(worker.savedAdmissions.get(nextCommand.turnId)?.status, "succeeded");
    assert.equal(worker.models.length, 2);
  },
);
