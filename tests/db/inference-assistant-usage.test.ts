import assert from "node:assert/strict";
import { createRequire, isBuiltin } from "node:module";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import { build } from "esbuild";
import { createWorkersAI } from "workers-ai-provider";

import type { NativeAssistantModelRequest } from "../../src/ai/assistant/usage";
import { assistantPolicySchema } from "../../src/config/assistant";
import type { ClaimInference } from "../../src/db/usage";

type Usage = { inputTokens: number; outputTokens: number };
type Scope = { workspaceId: string; requestId: string };
type Receipt = Scope & Usage;
type Runtime = {
  getAIBinding(): Ai;
  admitNativeModelRequest(input: NativeAssistantModelRequest): Promise<void>;
  reconcileInferenceUsage(): Promise<void>;
};
type RuntimeConstructor = new () => Runtime;

const model = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const scope: Scope = { workspaceId: "workspace-a", requestId: "request-a" };
const requireBuiltin = createRequire(import.meta.url);
let source: string;

before(async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../../src/ai/assistant-runtime.ts", import.meta.url))],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    packages: "external",
    plugins: [
      {
        name: "assistant-usage-runtime-boundaries",
        setup(build) {
          build.onResolve(
            {
              filter:
                /^(?:\.\.\/db\/(?:assistant|usage)|\.\.\/telemetry\/execution|\.\/(?:assistant|assistant-services|jobs))$/,
            },
            (args) => ({ path: args.path, external: true }),
          );
        },
      },
    ],
  });
  assert.ok(result.outputFiles[0]);
  source = result.outputFiles[0].text;
});

function fixture(
  raw: Ai,
  {
    failFirstRecord = false,
    failRequests = new Set<string>(),
    beforeExport,
  }: {
    failFirstRecord?: boolean;
    failRequests?: Set<string>;
    beforeExport?: () => Promise<void>;
  } = {},
) {
  const receipts: Receipt[] = [];
  const recorded: Receipt[] = [];
  const exported: ClaimInference[] = [];
  const pending = new Map<string, Receipt | ClaimInference | string>();
  const schedules: unknown[][] = [];
  const database = {};
  let recordAttempts = 0;
  let databaseAttempts = 0;
  let current: Scope | null = scope;
  const fixtureModule = { exports: {} as { AssistantAgent: RuntimeConstructor } };
  const evaluate = compileFunction(source, ["module", "exports", "require"]) as (
    module: typeof fixtureModule,
    exports: typeof fixtureModule.exports,
    require: (name: string) => unknown,
  ) => void;
  evaluate(fixtureModule, fixtureModule.exports, (name: string) => {
    if (isBuiltin(name) || name === "zod") return requireBuiltin(name) as unknown;
    if (name === "../telemetry/execution") {
      return {
        executionTrace: (_env: unknown, _scope: unknown, _name: string, run: () => unknown) =>
          run(),
      };
    }
    if (name === "./jobs") {
      return {
        withJobDatabase: (_env: unknown, run: (db: object) => unknown) => {
          databaseAttempts += 1;
          return run(database);
        },
      };
    }
    if (name === "../db/usage") {
      return {
        createUsageRepository(db: object) {
          assert.equal(db, database);
          return {
            recordInference(receipt: Receipt) {
              assert.deepEqual(pending.get(`assistant-usage:${receipt.requestId}`), receipt);
              recordAttempts += 1;
              if (
                (failFirstRecord && recordAttempts === 1) ||
                failRequests.has(receipt.requestId)
              ) {
                return Promise.reject(new Error("Synthetic usage persistence outage"));
              }
              recorded.push(receipt);
              return Promise.resolve();
            },
            async exportInference({ claim, usage }: { claim: ClaimInference; usage?: Usage }) {
              assert.deepEqual(pending.get(`assistant-usage:claim:${claim.requestId}`), claim);
              recordAttempts += 1;
              if ((failFirstRecord && recordAttempts === 1) || failRequests.has(claim.requestId)) {
                throw new Error("Synthetic usage persistence outage");
              }
              await beforeExport?.();
              exported.push(claim);
              if (usage) {
                recorded.push({
                  workspaceId: claim.workspaceId,
                  requestId: claim.requestId,
                  inputTokens: usage.inputTokens,
                  outputTokens: usage.outputTokens,
                });
              }
            },
          };
        },
      };
    }
    if (name !== "./assistant") return {};

    return {
      AssistantAgent: class {
        ctx = {
          storage: {
            get: (key: string) => Promise.resolve(structuredClone(pending.get(key))),
            put: (key: string, value: Receipt | ClaimInference | string) => {
              if (typeof value !== "string" && "inputTokens" in value) {
                assert.equal(key, `assistant-usage:${value.requestId}`);
                receipts.push(value);
              }
              pending.set(key, structuredClone(value));
              return Promise.resolve();
            },
            list: ({
              prefix,
              limit,
              startAfter,
            }: {
              prefix: string;
              limit: number;
              startAfter?: string;
            }) => {
              assert.equal(prefix, "assistant-usage:");
              assert.ok(limit === 20 || limit === 1);
              return Promise.resolve(
                new Map(
                  [...pending]
                    .filter(([key]) => key.startsWith(prefix) && (!startAfter || key > startAfter))
                    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                    .slice(0, limit),
                ),
              );
            },
            delete: (keys: string | string[]) => {
              for (const key of Array.isArray(keys) ? keys : [keys]) {
                assert.ok(
                  key === "assistant-usage-cursor" ||
                    recorded.some((receipt) => `assistant-usage:${receipt.requestId}` === key) ||
                    exported.some((claim) => `assistant-usage:claim:${claim.requestId}` === key),
                  "retain raw evidence until SQL acknowledges it",
                );
                pending.delete(key);
              }
              return Promise.resolve();
            },
          },
        };
        getAIBinding() {
          return raw;
        }
        currentAssistantModelRequest() {
          assert.ok(current, "capture must happen before the request, not after stream completion");
          return { ...current, policy: { model } };
        }
        schedule(...args: unknown[]) {
          schedules.push(args);
          return Promise.resolve();
        }
      },
    };
  });
  let agent = new fixtureModule.exports.AssistantAgent();
  return {
    binding: agent.getAIBinding(),
    receipts,
    recorded,
    exported,
    pending,
    schedules,
    admit: (input: NativeAssistantModelRequest) => agent.admitNativeModelRequest(input),
    databaseAttempts: () => databaseAttempts,
    reconcile: () => agent.reconcileInferenceUsage(),
    restart() {
      agent = new fixtureModule.exports.AssistantAgent();
    },
    clearScope() {
      current = null;
    },
  };
}

function sse(events: unknown[], done = true) {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
      (done ? "data: [DONE]\n\n" : ""),
  ).body!;
}

async function collect<T>(stream: ReadableStream<T>): Promise<T[]> {
  const reader = stream.getReader();
  const parts: T[] = [];
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) return parts;
      parts.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
}

void test("installed provider requests raw stream usage through Assistant composition and pins the receipt", async () => {
  let calls = 0;
  const raw = {
    run(receivedModel: string, inputs: Record<string, unknown>) {
      calls += 1;
      assert.equal(this, raw);
      assert.equal(receivedModel, model);
      assert.equal(inputs.stream, true);
      assert.equal(inputs.max_tokens, 128);
      assert.equal(inputs.reasoning_effort, "low");
      assert.deepEqual(inputs.stream_options, { include_usage: true });
      return Promise.resolve(
        sse([
          { choices: [{ delta: { content: "hello" }, finish_reason: null }], usage: null },
          { choices: [{ delta: {}, finish_reason: "stop" }], usage: null },
          { choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } },
          { response: "", usage: { prompt_tokens: 17, completion_tokens: 3, total_tokens: 20 } },
        ]),
      );
    },
  };
  const observed = fixture(raw as unknown as Ai);
  const provider = createWorkersAI({ binding: observed.binding });
  const result = await provider(model).doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "synthetic greeting" }] }],
    maxOutputTokens: 128,
    providerOptions: { "workers-ai": { reasoning_effort: "low" } },
  });
  observed.clearScope();
  const parts = await collect(result.stream);
  assert.ok(parts.some((part) => part.type === "text-delta" && part.delta === "hello"));
  assert.deepEqual(observed.receipts, [{ ...scope, inputTokens: 17, outputTokens: 3 }]);
  assert.equal(observed.databaseAttempts(), 0, "stream completion never waits for SQL");
  await observed.reconcile();
  assert.deepEqual(observed.recorded, observed.receipts);
  assert.equal(observed.pending.size, 0);
  assert.deepEqual(observed.schedules, [[60, "reconcileInferenceUsage"]]);
  assert.equal(calls, 1);
});

void test("requesting usage never turns absent, partial or unterminated provider evidence into a receipt", async () => {
  for (const [usage, done] of [
    [undefined, true],
    [{ prompt_tokens: 17 }, true],
    [{ prompt_tokens: 17, completion_tokens: 3 }, false],
  ] as const) {
    const observed = fixture({
      run: () =>
        Promise.resolve(
          sse([{ choices: [{ delta: { content: "hello" }, finish_reason: "stop" }], usage }], done),
        ),
    } as unknown as Ai);
    const result = await createWorkersAI({ binding: observed.binding })(model).doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "synthetic greeting" }] }],
    });
    const parts = await collect(result.stream);
    const finish = parts.find((part) => part.type === "finish");
    assert.ok(finish);
    if (usage === undefined) {
      assert.equal(finish.usage.inputTokens.total, 0, "the SDK synthesizes zero without raw usage");
      assert.equal(finish.usage.outputTokens.total, 0);
    }
    assert.deepEqual(observed.receipts, []);
    assert.deepEqual(observed.recorded, []);
    assert.equal(observed.pending.size, 0);
    assert.deepEqual(observed.schedules, []);
  }
});

void test("binding adaptation preserves inputs/options and nonstreaming raw usage", async () => {
  const calls: unknown[][] = [];
  const raw = {
    run(...args: unknown[]) {
      assert.equal(this, raw);
      calls.push(args);
      return Promise.resolve({ usage: { prompt_tokens: 0, completion_tokens: 0 } });
    },
    get marker() {
      assert.equal(this, raw);
      return "binding-receiver";
    },
  };
  const observed = fixture(raw as unknown as Ai);
  const inputs = Object.freeze({
    messages: [{ role: "user", content: "synthetic greeting" }],
    stream: true,
    stream_options: Object.freeze({ include_usage: false, include_obfuscation: false }),
  });
  const options = { extraHeaders: { "x-session-affinity": "synthetic-session" } };
  await observed.binding.run(model, inputs, options);
  assert.deepEqual(calls[0], [
    model,
    { ...inputs, stream_options: { include_usage: true, include_obfuscation: false } },
    options,
  ]);
  assert.equal(inputs.stream_options.include_usage, false);
  const nonstreaming = { messages: inputs.messages, stream: false };
  await observed.binding.run(model, nonstreaming, options);
  assert.equal(calls[1]?.[1], nonstreaming);
  assert.equal(calls[1]?.[2], options);
  assert.equal(Reflect.get(observed.binding, "marker"), "binding-receiver");
  assert.deepEqual(observed.receipts, [
    { ...scope, inputTokens: 0, outputTokens: 0 },
    { ...scope, inputTokens: 0, outputTokens: 0 },
  ]);
  assert.equal(observed.databaseAttempts(), 0);
  await observed.reconcile();
  assert.deepEqual(observed.recorded, [observed.receipts[0]]);
  assert.equal(observed.pending.size, 0);
});

void test("usage persistence failure retains the pinned raw receipt for reconciliation", async () => {
  const observed = fixture(
    {
      run: () => Promise.resolve({ usage: { prompt_tokens: 17, completion_tokens: 3 } }),
    } as unknown as Ai,
    { failFirstRecord: true },
  );
  await observed.binding.run(model, { messages: [], stream: false });
  observed.clearScope();
  const receipt = { ...scope, inputTokens: 17, outputTokens: 3 };
  assert.deepEqual(observed.receipts, [receipt]);
  assert.deepEqual(observed.recorded, []);
  assert.deepEqual([...observed.pending.values()], [receipt]);
  await observed.reconcile();
  assert.deepEqual(observed.recorded, []);
  assert.deepEqual(observed.pending.get(`assistant-usage:${scope.requestId}`), receipt);
  assert.deepEqual(observed.schedules, [
    [60, "reconcileInferenceUsage"],
    [60, "reconcileInferenceUsage"],
  ]);

  await observed.reconcile();
  assert.deepEqual(observed.recorded, [receipt]);
  assert.equal(observed.pending.size, 0);
  assert.equal(observed.receipts.length, 1, "reconciliation must not repeat inference");
});

void test("conflicting late raw totals cannot replace a queued authoritative receipt", async () => {
  let calls = 0;
  const observed = fixture({
    run: () => {
      calls += 1;
      return Promise.resolve({
        usage: { prompt_tokens: calls === 1 ? 17 : 18, completion_tokens: 3 },
      });
    },
  } as unknown as Ai);
  await observed.binding.run(model, { messages: [], stream: false });
  await assert.rejects(
    observed.binding.run(model, { messages: [], stream: false }),
    /conflicts with its local receipt/,
  );
  assert.deepEqual(observed.pending.get(`assistant-usage:${scope.requestId}`), {
    ...scope,
    inputTokens: 17,
    outputTokens: 3,
  });
  assert.equal(observed.databaseAttempts(), 0);
});

function nativeRequest(requestId = scope.requestId): NativeAssistantModelRequest {
  return {
    ...scope,
    requestId,
    turnId: "turn-a",
    inputTokenBound: 100,
    policy: assistantPolicySchema.parse({
      version: "assistant-v1",
      skillVersion: "assistant-skills-v6",
      model,
    }),
  };
}

void test("native admission persists and schedules before provider I/O without touching SQL", async () => {
  let calls = 0;
  const observed = fixture({
    run: () => {
      calls += 1;
      assert.ok(observed.pending.has(`assistant-usage:claim:${scope.requestId}`));
      assert.deepEqual(observed.schedules, [[60, "reconcileInferenceUsage"]]);
      throw new Error("Synthetic provider failure");
    },
  } as unknown as Ai);
  const input = nativeRequest();
  await observed.admit(input);
  assert.equal(observed.databaseAttempts(), 0);
  await assert.rejects(observed.admit(input), /already admitted/);
  await assert.rejects(observed.admit({ ...input, inputTokenBound: 200 }), /already admitted/);
  await assert.rejects(
    () => observed.binding.run(model, { messages: [], stream: false }),
    /Synthetic provider failure/,
  );
  await observed.reconcile();
  assert.deepEqual(observed.exported, [
    {
      ...scope,
      model,
      inputTokenBound: 100,
      maxOutputTokens: input.policy.maxOutputTokens,
    },
  ]);
  assert.deepEqual(observed.recorded, [], "unknown usage must never become zero");
  assert.equal(observed.pending.size, 0);
  assert.equal(calls, 1, "export must not repeat provider dispatch");
});

void test("native claims and complete receipts survive a database failure and export together", async () => {
  const observed = fixture(
    {
      run: () => Promise.resolve({ usage: { prompt_tokens: 17, completion_tokens: 3 } }),
    } as unknown as Ai,
    { failFirstRecord: true },
  );
  await observed.admit(nativeRequest());
  // Fail the claim-only export before the provider reports its totals.
  await observed.reconcile();
  assert.ok(observed.pending.has(`assistant-usage:claim:${scope.requestId}`));
  await observed.binding.run(model, { messages: [], stream: false });
  assert.equal(observed.databaseAttempts(), 1, "provider completion does not start SQL");
  await observed.reconcile();
  assert.equal(observed.exported.length, 1);
  assert.deepEqual(observed.recorded, [{ ...scope, inputTokens: 17, outputTokens: 3 }]);
  assert.equal(observed.pending.size, 0);
});

void test("late totals remain queued while a claim-only SQL export is in flight", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const observed = fixture(
    {
      run: () => Promise.resolve({ usage: { prompt_tokens: 17, completion_tokens: 3 } }),
    } as unknown as Ai,
    {
      beforeExport: async () => {
        entered.resolve();
        await release.promise;
      },
    },
  );
  await observed.admit(nativeRequest());
  const exporting = observed.reconcile();
  await entered.promise;
  await observed.binding.run(model, { messages: [], stream: false });
  assert.deepEqual(observed.recorded, [], "a blocked SQL export cannot block provider completion");
  release.resolve();
  await exporting;
  assert.equal(observed.exported.length, 1);
  assert.deepEqual(observed.recorded, []);
  assert.ok(observed.pending.has(`assistant-usage:${scope.requestId}`));
  await observed.reconcile();
  assert.deepEqual(observed.recorded, [{ ...scope, inputTokens: 17, outputTokens: 3 }]);
  assert.equal(observed.pending.size, 0);
});

void test("a failing first batch does not starve later claims, and the cursor wraps for retry", async () => {
  const failures = new Set(
    Array.from({ length: 20 }, (_, i) => `request-${String(i).padStart(2, "0")}`),
  );
  const observed = fixture({} as Ai, { failRequests: failures });
  for (let i = 0; i < 21; i += 1) {
    await observed.admit(nativeRequest(`request-${String(i).padStart(2, "0")}`));
  }
  await observed.reconcile();
  assert.equal(observed.databaseAttempts(), 20);
  assert.equal(observed.exported.length, 0);
  observed.restart();
  await observed.reconcile();
  assert.equal(observed.databaseAttempts(), 21);
  assert.deepEqual(
    observed.exported.map((claim) => claim.requestId),
    ["request-20"],
  );
  failures.clear();
  await observed.reconcile();
  assert.equal(observed.exported.length, 21);
  assert.equal(observed.pending.size, 0);
});

void test("Summary composition requests streaming usage and persists only complete raw receipts", async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../../src/ai/summary/agent.ts", import.meta.url))],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    packages: "external",
    plugins: [
      {
        name: "summary-usage-runtime-boundaries",
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (
              args.importer.endsWith("/src/ai/summary/agent.ts") &&
              args.path !== "../inference" &&
              args.path !== "./usage"
            ) {
              return { path: args.path, external: true };
            }
          });
        },
      },
    ],
  });
  assert.ok(result.outputFiles[0]);
  type SummaryState = { scope: { policy: { model: string } }; pendingUsage: Usage | null };
  type SummaryRuntime = { getAIBinding(): Ai; state: SummaryState };

  for (const usage of [undefined, { prompt_tokens: 23, completion_tokens: 7 }]) {
    const persisted: SummaryState[] = [];
    const schedules: unknown[][] = [];
    let calls = 0;
    const raw = {
      run(receivedModel: string, inputs: Record<string, unknown>) {
        calls += 1;
        assert.equal(this, raw);
        assert.equal(receivedModel, model);
        assert.equal(inputs.stream, true);
        assert.deepEqual(inputs.stream_options, { include_usage: true });
        return Promise.resolve(
          sse([
            { choices: [{ delta: { content: "synthetic summary" }, finish_reason: "stop" }] },
            { choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } },
            { response: "", usage },
          ]),
        );
      },
    };
    const fixtureModule = {
      exports: {} as { SummaryAgent: new () => SummaryRuntime },
    };
    const evaluate = compileFunction(result.outputFiles[0].text, [
      "module",
      "exports",
      "require",
    ]) as (
      module: typeof fixtureModule,
      exports: typeof fixtureModule.exports,
      require: (name: string) => unknown,
    ) => void;
    evaluate(fixtureModule, fixtureModule.exports, (name) => {
      if (name === "zod" || isBuiltin(name)) return requireBuiltin(name);
      if (name !== "@cloudflare/think") return {};
      return {
        Think: class {
          state: SummaryState = {
            scope: { policy: { model } },
            pendingUsage: null,
          };
          getAIBinding() {
            return raw;
          }
          setState(state: SummaryState) {
            this.state = state;
            persisted.push(state);
          }
          schedule(...args: unknown[]) {
            assert.equal(persisted.length, 1, "persist raw evidence before scheduling settlement");
            schedules.push(args);
            return Promise.resolve();
          }
        },
      };
    });
    const agent = new fixtureModule.exports.SummaryAgent();
    const output = await createWorkersAI({ binding: agent.getAIBinding() })(model).doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "synthetic summary request" }] }],
    });
    await collect(output.stream);
    assert.equal(calls, 1);
    assert.equal(persisted.length, usage ? 1 : 0);
    assert.deepEqual(agent.state.pendingUsage, usage ? { inputTokens: 23, outputTokens: 7 } : null);
    assert.deepEqual(schedules, usage ? [[60, "reconcileSummaryUsage"]] : []);
  }
});
