import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { before, test } from "node:test";

import { build } from "esbuild";

type Key = { workspaceId: string; runId: string };
type Agent = {
  startResearch(key: Key): Promise<string>;
  cancelResearch(): Promise<void>;
};
type Environment = {
  execution(): Promise<{ status: string; policy: { executionVersion: string } }>;
  runWorkflow(): Promise<string>;
  listSubmissions(): Promise<Array<{ submissionId: string }>>;
  cancelSubmission(id: string): Promise<void>;
  RESEARCH_INVESTIGATION_WORKFLOW: {
    get(id: string): Promise<{
      status(): Promise<{ status: string }>;
      terminate(): Promise<void>;
    }>;
  };
};

class Storage {
  values = new Map<string, unknown>();
  onPut: ((value: unknown) => void) | undefined;

  get<T>(key: string): Promise<T | undefined> {
    return Promise.resolve(this.values.get(key) as T | undefined);
  }

  put(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value));
    this.onPut?.(value);
    return Promise.resolve();
  }

  delete(key: string): Promise<boolean> {
    return Promise.resolve(this.values.delete(key));
  }
}

let Runtime: new (ctx: { storage: Storage }, env: Environment) => Agent;
const key: Key = {
  workspaceId: "10000000-0000-4000-8000-000000000001",
  runId: "10000000-0000-4000-8000-000000000002",
};

before(async () => {
  const result = await build({
    entryPoints: ["src/ai/research/agent/runtime.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "research-runtime-boundaries",
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) =>
            args.importer.endsWith("/research/agent/runtime.ts")
              ? { path: "boundaries", namespace: "research-runtime-test" }
              : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: "research-runtime-test" }, () => ({
            contents: `
              export class ResearchWorkflowAgent {
                constructor(ctx, env) { this.ctx = ctx; this.env = env; }
                getWorkflow() { return undefined; }
                runWorkflow() { return this.env.runWorkflow(); }
                listSubmissions() { return this.env.listSubmissions(); }
                cancelSubmission(id) { return this.env.cancelSubmission(id); }
              }
              export const createOperations = (env) => ({ executionState: () => env.execution() });
              export const createResearchAgentOperationsRepository = () => {};
              export const createUsageRepository = () => {};
              export const withResearchRunDatabase = () => {};
              export const reportDiagnostic = () => {};
              export const withTraceContext = (_carrier, work) => work();
              export const executionTrace = (_env, _scope, _name, work) => work();
              export const observeScopedInferenceUsage = () => {};
              export const requestInferenceStreamUsage = () => {};
            `,
            loader: "js",
          }));
        },
      },
    ],
  });
  const runtimeModule = (await import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0]!.text).toString("base64")}`
  )) as { ResearchWorkflowAgent: typeof Runtime };
  Runtime = runtimeModule.ResearchWorkflowAgent;
});

function fixture() {
  const storage = new Storage();
  const events: string[] = [];
  const state = { exists: false, terminated: false, starts: 0 };
  const env: Environment = {
    execution: () =>
      Promise.resolve({
        status: "queued",
        policy: { executionVersion: "research-workflow-v3" },
      }),
    runWorkflow: () => {
      state.starts += 1;
      state.exists = true;
      events.push("created");
      return Promise.resolve(key.runId);
    },
    listSubmissions: () => Promise.resolve([{ submissionId: "prompt-1" }]),
    cancelSubmission: () => {
      events.push("submission-cancelled");
      return Promise.resolve();
    },
    RESEARCH_INVESTIGATION_WORKFLOW: {
      get: () =>
        Promise.resolve({
          status: () =>
            state.exists
              ? Promise.resolve({ status: state.terminated ? "terminated" : "running" })
              : Promise.reject(new Error("instance.not_found")),
          terminate: () => {
            state.terminated = true;
            events.push("terminated");
            return Promise.resolve();
          },
        }),
    },
  };
  return { storage, env, state, events };
}

void test("cancellation cannot acknowledge absence while an admitted create is in flight; late creation is terminated first", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fenced = Promise.withResolvers<void>();
  f.storage.onPut = (value) => {
    if (value === true) fenced.resolve();
  };
  f.env.runWorkflow = async () => {
    f.state.starts += 1;
    entered.resolve();
    await release.promise;
    f.state.exists = true;
    f.events.push("created");
    return key.runId;
  };
  const agent = new Runtime({ storage: f.storage }, f.env);
  const starting = agent.startResearch(key);
  await entered.promise;
  let acknowledged = false;
  const cancelling = agent.cancelResearch().then(() => {
    acknowledged = true;
    f.events.push("acknowledged");
  });
  await fenced.promise;
  assert.equal(f.state.exists, false, "The exact reviewed absent-workflow window is held open.");
  assert.equal(acknowledged, false);
  release.resolve();
  await Promise.all([starting, cancelling]);
  assert.deepEqual(f.events, ["created", "terminated", "submission-cancelled", "acknowledged"]);
  assert.equal(f.state.starts, 1);
  await new Runtime({ storage: f.storage }, f.env).startResearch(key);
  assert.equal(f.state.starts, 1, "The cancellation fence survives agent reconstruction.");
});

void test("cancellation fences a stale active read before it can create", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fenced = Promise.withResolvers<void>();
  f.storage.onPut = (value) => {
    if (value === true) fenced.resolve();
  };
  f.env.execution = async () => {
    entered.resolve();
    await release.promise;
    return { status: "queued", policy: { executionVersion: "research-workflow-v3" } };
  };
  const agent = new Runtime({ storage: f.storage }, f.env);
  const starting = agent.startResearch(key);
  await entered.promise;
  const cancelling = agent.cancelResearch();
  await fenced.promise;
  release.resolve();
  await Promise.all([starting, cancelling]);
  assert.equal(f.state.starts, 0);
});

void test("lost create response retains cleanup uncertainty across eviction until the late instance can be terminated", async () => {
  const f = fixture();
  f.env.runWorkflow = () => {
    f.state.starts += 1;
    return Promise.reject(new Error("create response lost"));
  };
  const agent = new Runtime({ storage: f.storage }, f.env);
  await assert.rejects(agent.startResearch(key), /create response lost/);
  await assert.rejects(agent.cancelResearch(), /instance.not_found/);
  const recovered = new Runtime({ storage: f.storage }, f.env);
  await assert.rejects(recovered.cancelResearch(), /instance.not_found/);
  await recovered.startResearch(key);
  assert.equal(f.state.starts, 1, "Cancellation must not replay an uncertain create.");
  f.state.exists = true;
  await recovered.cancelResearch();
  assert.equal(f.state.terminated, true);
  assert.deepEqual(f.events, ["terminated", "submission-cancelled"]);
});
