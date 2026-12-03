import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";

import { build } from "esbuild";

import type { createAssistantServices } from "../../src/ai/assistant-services";
import type { dispatchResearchRun } from "../../src/ai/research/runs/dispatch";
import type { cancelResearchRun } from "../../src/server/research-runs";

type Harness = {
  createAssistantServices: typeof createAssistantServices;
  dispatchResearchRun: typeof dispatchResearchRun;
  cancelResearchRun: typeof cancelResearchRun;
  state: {
    noteId: string | null;
    requests: Array<{ input: { noteId: string | null }; turnId: string }>;
    finishes: Array<{ status: string; error: string }>;
    diagnostics: Array<{ details: { reason: string } }>;
    workStatus: string;
    agentLookups: number;
    starts: number;
    cancellations: number;
    acknowledgements: number;
    executionVersion: string;
    startError: Error | null;
    initializationError: Error | null;
    agentCancellationError: Error | null;
    cleanupGate: Promise<void> | null;
    cleanupError: Error | null;
    tasks: Promise<void>[];
    accelerations: Array<{ key: { workspaceId: string; runId: string }; cancel: boolean }>;
  };
};

let harness: Harness;

const workspaceId = "10000000-0000-4000-8000-000000000001";
const noteId = "10000000-0000-4000-8000-000000000002";
const turnId = "10000000-0000-4000-8000-000000000003";
const operationId = "10000000-0000-4000-8000-000000000004";
const threadId = "10000000-0000-4000-8000-000000000005";

// Exercise the real service/tool parsing and dispatcher with only external
// persistence, runtime and diagnostics boundaries substituted.
before(async () => {
  const result = await build({
    stdin: {
      contents: `
        export { createAssistantServices } from "./src/ai/assistant-services";
        export { dispatchResearchRun } from "./src/ai/research/runs/dispatch";
        export { cancelResearchRun } from "./src/server/research-runs";
        export { state } from "test-boundaries";
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: "node",
    format: "esm",
    conditions: ["react-server"],
    write: false,
    plugins: [
      {
        name: "research-boundaries",
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) => {
            if (
              args.path === "test-boundaries" ||
              ((args.importer.endsWith("/assistant/services/implementation.ts") ||
                args.importer.endsWith("/research/runs/dispatch.ts") ||
                args.importer.endsWith("/server/research-runs.ts")) &&
                (/\/db\/|\/telemetry\/|^agents$/.test(args.path) ||
                  [
                    "../context/retrieval",
                    "../../jobs",
                    "../../research",
                    "../../research/runs",
                    "./jobs",
                    "./research",
                    "./research/runs",
                    "../agent-settlement",
                    "./environment",
                    "cloudflare:workers",
                    "@/ai/research/runs",
                    "@opennextjs/cloudflare",
                  ].includes(args.path)))
            ) {
              return { path: "boundaries", namespace: "research-test" };
            }
          });
          builder.onLoad({ filter: /.*/, namespace: "research-test" }, () => ({
            contents: `
              export const state = {
                noteId: null, requests: [], finishes: [], diagnostics: [],
                workStatus: "running", agentLookups: 0, starts: 0,
                cancellations: 0, acknowledgements: 0,
                executionVersion: "research-workflow-v3", startError: null, agentCancellationError: null,
                cleanupGate: null, cleanupError: null, tasks: [], accelerations: []
              };
              const repository = {
                execution: async () => ({
                  principal: { id: "actor" },
                  thread: { id: "${threadId}", noteId: state.noteId },
                  turn: { id: "${turnId}", status: "running" },
                  policy: {
                    version: "assistant-v1", skillVersion: "assistant-skills-v6",
                    model: "test-model"
                  }
                }),
                request: async (_principal, input, _policy, turnId) => {
                  state.requests.push({ input, turnId });
                  return { id: input.commandId, status: "blocked", question: input.question };
                },
                loadExecutionState: async () => ({
                  status: state.workStatus,
                  policy: {
                    version: "research-v1", promptVersion: "research-extract-v2",
                    provider: "workers-ai", model: "test-model",
                    executionVersion: state.executionVersion
                  }
                }),
                finish: async (_key, input) => { state.finishes.push(input); },
                cancel: async (_principal, _workspaceId, runId) => {
                  state.workStatus = "cancelled";
                  return { id: runId, status: "cancelled" };
                },
                acknowledgeCancellation: async () => { state.acknowledgements += 1; }
              };
              export const createAssistantRepository = () => repository;
              export const createResearchRunsRepository = () => repository;
              export const withJobDatabase = async (_env, work) => work({});
              export const withResearchRunDatabase = withJobDatabase;
              export const withDatabase = async (work) => work({});
              export const waitUntil = (task) => { state.tasks.push(task); };
              export const getCloudflareContext = () => ({ env: {}, ctx: { waitUntil } });
              export const reportDiagnostic = (input) => state.diagnostics.push(input);
              export const getAgentByName = async () => {
                state.agentLookups += 1;
                if (state.initializationError) throw state.initializationError;
                return {
                  startResearch: async () => {
                    state.starts += 1;
                    if (state.startError) throw state.startError;
                  },
                  cancelResearch: async () => {
                    state.cancellations += 1;
                    if (state.agentCancellationError) throw state.agentCancellationError;
                  }
                };
              };
              export const createAssistantReaders = () => ({});
              export const createAssistantEvidenceRepository = () => ({});
              export const readAssistantTranscriptEvidence = () => ({});
              export const createConversationSummaryRepository = () => ({});
              export const createWorkspaceRepository = () => ({});
              export const createResearchEvidenceRepository = () => ({});
              export const createResearchRepository = () => ({});
              export const createUsageRepository = () => ({});
              export const executionTrace = {};
              export const dispatchResearchItem = async () => {};
              export const dispatchResearchRun = async (_env, key, cancel) => {
                state.accelerations.push({ key, cancel });
                await state.cleanupGate;
                if (state.cleanupError) throw state.cleanupError;
              };
              export const settleResearchAgentOperations = async () => {};
            `,
            loader: "js",
          }));
        },
      },
    ],
  });
  harness = (await import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0]!.text).toString("base64")}`
  )) as Harness;
});

beforeEach(() => {
  harness.state.finishes = [];
  harness.state.diagnostics = [];
  harness.state.workStatus = "running";
  harness.state.agentLookups = 0;
  harness.state.starts = 0;
  harness.state.cancellations = 0;
  harness.state.acknowledgements = 0;
  harness.state.executionVersion = "research-workflow-v3";
  harness.state.startError = null;
  harness.state.initializationError = null;
  harness.state.agentCancellationError = null;
  harness.state.cleanupGate = null;
  harness.state.cleanupError = null;
  harness.state.tasks = [];
  harness.state.accelerations = [];
});

void test("assistant dispatch inherits note lineage for omitted/null arguments and retains explicit destinations", async () => {
  const services = harness.createAssistantServices({
    ASSISTANT_ENABLED: "true",
    ASSISTANT_MODEL: "test-model",
  } as Cloudflare.Env);
  const explicitNoteId = "10000000-0000-4000-8000-000000000006";
  for (const [threadNote, inputNote, expected] of [
    [noteId, undefined, noteId],
    [noteId, null, noteId],
    [noteId, explicitNoteId, explicitNoteId],
    [null, undefined, null],
    [null, null, null],
    [null, explicitNoteId, explicitNoteId],
  ] as const) {
    harness.state.noteId = threadNote;
    await services.executeTool(
      "research_dispatch",
      {
        question: "Investigate the public program",
        ...(inputNote === undefined ? {} : { noteId: inputNote }),
      },
      {
        workspaceId,
        threadId,
        turnId,
        operationId,
        principal: { id: "actor" },
      } as Parameters<typeof services.executeTool>[2],
    );
    const request = harness.state.requests.at(-1)!;
    assert.equal(request.input.noteId, expected);
    assert.equal(request.turnId, turnId);
  }
});

void test("workflow terminal publication classifies only bounded known failures", async () => {
  for (const [status, error, expectedReason, expectedMessage] of [
    [
      "errored",
      {
        name: "Error",
        message: "ThinkPromptError: RESEARCH_CONTEXT_CAPACITY_EXCEEDED: private detail SECRET",
      },
      "context_limit",
      /pinned model context limit.*narrower investigation/,
    ],
    [
      "errored",
      { name: "ThinkPromptError", message: "Research model context exceeds its pinned limit." },
      "context_limit",
      /pinned model context limit.*narrower investigation/,
    ],
    [
      "errored",
      {
        name: "Error",
        message: "ThinkPromptError: Research model context exceeds its pinned limit.",
      },
      "context_limit",
      /pinned model context limit.*narrower investigation/,
    ],
    [
      "errored",
      { name: "ThinkPromptError", message: "private prompt and provider token SECRET" },
      "workflow_failed",
      /^Research investigation failed before publication\.$/,
    ],
    [
      "errored",
      {
        name: "ThinkPromptError",
        message: "Research model context exceeds its pinned limit. SECRET",
      },
      "workflow_failed",
      /^Research investigation failed before publication\.$/,
    ],
    [
      "errored",
      {
        name: "Error",
        message: "ThinkPromptError: Research model context exceeds its pinned limit. SECRET",
      },
      "workflow_failed",
      /^Research investigation failed before publication\.$/,
    ],
    [
      "terminated",
      undefined,
      "workflow_terminated",
      /^Research investigation was terminated before publication\.$/,
    ],
  ] as const) {
    harness.state.finishes = [];
    harness.state.diagnostics = [];
    await harness.dispatchResearchRun(
      {
        RESEARCH_ENABLED: "true",
        RESEARCH_AGENT_ENABLED: "true",
        RESEARCH_WORKFLOW_AGENT: {},
        RESEARCH_INVESTIGATION_WORKFLOW: {
          get: () => Promise.resolve({ status: () => Promise.resolve({ status, error }) }),
        },
      } as unknown as Parameters<typeof dispatchResearchRun>[0],
      { workspaceId, runId: operationId },
    );
    assert.equal(harness.state.finishes.length, 1);
    assert.equal(harness.state.finishes[0]!.status, "failed");
    assert.equal(harness.state.starts, 0, "Existing terminal workflows must not be recreated.");
    assert.match(harness.state.finishes[0]!.error, expectedMessage);
    assert.equal(harness.state.diagnostics[0]?.details.reason, expectedReason);
    assert.doesNotMatch(
      JSON.stringify([harness.state.finishes, harness.state.diagnostics]),
      /SECRET|private prompt/,
    );
  }
});

void test("disabled V3 admission reconciles existing workflows without obtaining or starting an agent", async () => {
  for (const status of ["errored", "terminated", "complete", "running", "queued"]) {
    harness.state.finishes = [];
    let inspected = 0;
    await harness.dispatchResearchRun(
      {
        RESEARCH_AGENT_ENABLED: "false",
        // Reconciliation needs only the existing Workflow, not an Agent binding.
        RESEARCH_INVESTIGATION_WORKFLOW: {
          get: () =>
            Promise.resolve({
              status: () => {
                inspected += 1;
                return Promise.resolve({ status });
              },
            }),
        },
      } as unknown as Parameters<typeof dispatchResearchRun>[0],
      { workspaceId, runId: operationId },
    );
    assert.equal(inspected, 1);
    assert.equal(harness.state.agentLookups, 0);
    assert.equal(harness.state.starts, 0);
    assert.equal(
      harness.state.finishes.length,
      ["errored", "terminated", "complete"].includes(status) ? 1 : 0,
    );
    if (status === "complete") {
      assert.match(harness.state.finishes[0]!.error, /without a durably published report/);
    }
  }
});

void test("disabled queued admission intentionally tolerates only an absent workflow, including lazy status lookup", async () => {
  harness.state.workStatus = "queued";
  for (const boundary of ["get", "status"]) {
    harness.state.diagnostics = [];
    const missing = new Error(
      boundary === "get" ? "instance.not_found" : "workflows.api.error.instance.not_found [10400]",
    );
    await harness.dispatchResearchRun(
      {
        RESEARCH_AGENT_ENABLED: "false",
        RESEARCH_INVESTIGATION_WORKFLOW: {
          get: () =>
            boundary === "get"
              ? Promise.reject(missing)
              : Promise.resolve({ status: () => Promise.reject(missing) }),
        },
      } as unknown as Parameters<typeof dispatchResearchRun>[0],
      { workspaceId, runId: operationId },
    );
    assert.equal(harness.state.diagnostics[0]?.details.reason, "not_started_disabled");
    assert.equal(harness.state.finishes.length, 0);
    assert.equal(harness.state.agentLookups, 0);
  }
});

void test("missing running workflows, enabled admission failures and unexpected lookup errors remain observable", async () => {
  for (const [workStatus, enabled, message] of [
    ["running", "false", "instance.not_found"],
    ["queued", "true", "instance.not_found"],
    ["queued", "false", "Workflow service unavailable"],
    ["queued", "false", "lookup failed: workflows.api.error.instance.not_found [10400]"],
  ] as const) {
    harness.state.workStatus = workStatus;
    const failure = new Error(message);
    await assert.rejects(
      harness.dispatchResearchRun(
        {
          RESEARCH_ENABLED: "true",
          RESEARCH_AGENT_ENABLED: enabled,
          RESEARCH_WORKFLOW_AGENT: {},
          RESEARCH_INVESTIGATION_WORKFLOW: {
            get: () => Promise.resolve({ status: () => Promise.reject(failure) }),
          },
        } as unknown as Parameters<typeof dispatchResearchRun>[0],
        { workspaceId, runId: operationId },
      ),
      (error: unknown) => error === failure,
    );
    assert.equal(harness.state.finishes.length, 0);
    assert.equal(harness.state.diagnostics.length, 0);
  }
});

void test("both admission flags are required to start an absent queued V3 workflow", async () => {
  harness.state.workStatus = "queued";
  for (const researchEnabled of ["true", "false", undefined]) {
    for (const agentEnabled of ["true", "false", undefined]) {
      harness.state.starts = 0;
      harness.state.agentLookups = 0;
      const shouldStart = researchEnabled === "true" && agentEnabled === "true";
      await harness.dispatchResearchRun(
        {
          RESEARCH_ENABLED: researchEnabled,
          RESEARCH_AGENT_ENABLED: agentEnabled,
          RESEARCH_WORKFLOW_AGENT: {},
          RESEARCH_INVESTIGATION_WORKFLOW: {
            get: () => {
              assert.equal(harness.state.starts, Number(shouldStart));
              return Promise.resolve({
                status: () =>
                  harness.state.starts > 0
                    ? Promise.resolve({ status: "running" })
                    : Promise.reject(new Error("workflows.api.error.instance.not_found [10400]")),
              });
            },
          },
        } as unknown as Parameters<typeof dispatchResearchRun>[0],
        { workspaceId, runId: operationId },
      );
      assert.equal(harness.state.starts, Number(shouldStart));
      assert.equal(harness.state.agentLookups, Number(shouldStart));
      assert.equal(harness.state.finishes.length, 0);
    }
  }
});

void test("RESEARCH_ENABLED=false still reconciles an existing errored V3 workflow", async () => {
  await harness.dispatchResearchRun(
    {
      RESEARCH_ENABLED: "false",
      RESEARCH_AGENT_ENABLED: "true",
      RESEARCH_INVESTIGATION_WORKFLOW: {
        get: () => Promise.resolve({ status: () => Promise.resolve({ status: "errored" }) }),
      },
    } as unknown as Parameters<typeof dispatchResearchRun>[0],
    { workspaceId, runId: operationId },
  );
  assert.equal(harness.state.starts, 0);
  assert.equal(harness.state.agentLookups, 0);
  assert.equal(harness.state.finishes.length, 1);
});

for (const bindingAvailable of [true, false]) {
  const failure = bindingAvailable ? "rejected Agent initialization" : "missing Agent binding";
  void test(`${failure} still publishes the existing Workflow's terminal failure`, async () => {
    harness.state.workStatus = "queued";
    harness.state.initializationError = new Error("Agent initialization unavailable");
    const inspected: string[] = [];
    await harness.dispatchResearchRun(
      {
        RESEARCH_ENABLED: "true",
        RESEARCH_AGENT_ENABLED: "true",
        RESEARCH_WORKFLOW_AGENT: bindingAvailable ? {} : undefined,
        RESEARCH_INVESTIGATION_WORKFLOW: {
          get: (id: string) => {
            inspected.push(id);
            return { status: () => ({ status: "errored" }) };
          },
          create: () => assert.fail("Reconciliation must not create a Workflow."),
        },
      } as unknown as Parameters<typeof dispatchResearchRun>[0],
      { workspaceId, runId: operationId },
    );
    assert.deepEqual(inspected, [operationId]);
    assert.equal(harness.state.agentLookups, Number(bindingAvailable));
    assert.equal(harness.state.starts, 0);
    assert.deepEqual(harness.state.finishes, [
      { status: "failed", error: "Research investigation failed before publication." },
    ]);
  });
}

void test("a lost start acknowledgement reconciles the same instance; an unavailable status remains retryable", async () => {
  harness.state.workStatus = "queued";
  harness.state.startError = new Error("Agent response lost");
  const unavailable = new Error("Workflow service unavailable");
  for (const visible of [true, false]) {
    const dispatch = harness.dispatchResearchRun(
      {
        RESEARCH_ENABLED: "true",
        RESEARCH_AGENT_ENABLED: "true",
        RESEARCH_WORKFLOW_AGENT: {},
        RESEARCH_INVESTIGATION_WORKFLOW: {
          get: (id: string) => {
            assert.equal(id, operationId);
            return Promise.resolve({
              status: () =>
                visible ? Promise.resolve({ status: "running" }) : Promise.reject(unavailable),
            });
          },
        },
      } as unknown as Parameters<typeof dispatchResearchRun>[0],
      { workspaceId, runId: operationId },
    );
    if (visible) {
      await dispatch;
    } else {
      await assert.rejects(dispatch, (error) => error === unavailable);
    }
  }
  assert.equal(harness.state.starts, 2);
  assert.equal(harness.state.diagnostics.length, 2);
  assert.equal(harness.state.finishes.length, 0);
});

void test("queued V1 and V2 pins dispatch through their original runtime", async () => {
  harness.state.workStatus = "queued";
  const key = { workspaceId, runId: operationId };
  const starts: unknown[] = [];
  for (const version of ["workflow-v1", "research-agent-v2"]) {
    harness.state.executionVersion = version;
    await harness.dispatchResearchRun(
      {
        RESEARCH_ENABLED: "true",
        RESEARCH_AGENT_ENABLED: "true",
        RESEARCH_AGENT: {
          idFromName: (name: string) => name,
          get: () => ({ startResearchRun: (params: unknown) => starts.push(params) }),
        },
        RESEARCH_RUN_WORKFLOW: {
          create: (params: unknown) => starts.push(params),
          get: () => ({ status: () => ({ status: "running" }) }),
        },
      } as unknown as Parameters<typeof dispatchResearchRun>[0],
      key,
    );
  }
  assert.deepEqual(starts, [{ id: operationId, params: key }, key]);
  assert.equal(harness.state.agentLookups, 0);
});

void test("V3 cancellation acknowledges only after both runtime cleanup operations and safely retries failures", async () => {
  harness.state.workStatus = "cancelled";
  const failure = new Error("termination unavailable");
  let failTermination = true;
  let terminations = 0;
  const env = {
    RESEARCH_AGENT_ENABLED: "false",
    RESEARCH_WORKFLOW_AGENT: {},
    RESEARCH_INVESTIGATION_WORKFLOW: {
      get: () =>
        Promise.resolve({
          status: () => Promise.resolve({ status: "running" }),
          terminate: () => {
            terminations += 1;
            return failTermination ? Promise.reject(failure) : Promise.resolve();
          },
        }),
    },
  } as unknown as Parameters<typeof dispatchResearchRun>[0];
  const key = { workspaceId, runId: operationId };
  await assert.rejects(harness.dispatchResearchRun(env, key), (error) => error === failure);
  assert.equal(harness.state.acknowledgements, 0);
  assert.equal(harness.state.starts, 0);
  failTermination = false;
  await harness.dispatchResearchRun(env, key);
  assert.equal(harness.state.acknowledgements, 1);
  assert.equal(harness.state.cancellations, 2);
  assert.equal(terminations, 2);

  harness.state.agentCancellationError = failure;
  await assert.rejects(harness.dispatchResearchRun(env, key), (error) => error === failure);
  assert.equal(harness.state.acknowledgements, 1);
});

void test("cancelled V1/V3 queued work acknowledges absent instances without starting a workflow", async () => {
  harness.state.workStatus = "cancelled";
  for (const executionVersion of ["workflow-v1", "research-workflow-v3"]) {
    harness.state.executionVersion = executionVersion;
    const binding = {
      get: () => Promise.resolve({ status: () => Promise.reject(new Error("instance.not_found")) }),
      create: () => assert.fail("Cancellation must never create a Workflow."),
    };
    await harness.dispatchResearchRun(
      {
        RESEARCH_AGENT_ENABLED: "false",
        RESEARCH_WORKFLOW_AGENT: {},
        RESEARCH_INVESTIGATION_WORKFLOW: binding,
        RESEARCH_RUN_WORKFLOW: binding,
      } as unknown as Parameters<typeof dispatchResearchRun>[0],
      { workspaceId, runId: operationId },
    );
  }
  assert.equal(harness.state.acknowledgements, 2);
  assert.equal(harness.state.starts, 0);
});

void test("API and assistant cancellation acknowledge persistence before background cleanup settles", async () => {
  let release!: () => void;
  harness.state.cleanupGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.state.cleanupError = new Error("private cleanup failure");
  const run = await harness.cancelResearchRun(
    { id: "actor", email: null },
    workspaceId,
    operationId,
  );
  assert.equal(run.status, "cancelled");
  assert.equal(harness.state.tasks.length, 1);

  const services = harness.createAssistantServices({
    ASSISTANT_ENABLED: "true",
    ASSISTANT_MODEL: "test-model",
  } as Cloudflare.Env);
  const result = await services.executeTool("research_cancel", { runId: operationId }, {
    workspaceId,
    threadId,
    turnId,
    operationId,
    principal: { id: "actor" },
  } as Parameters<typeof services.executeTool>[2]);
  assert.match(result.summary, /cancelled/);
  assert.equal(harness.state.tasks.length, 2);
  assert.deepEqual(harness.state.accelerations, [
    { key: { workspaceId, runId: operationId }, cancel: true },
    { key: { workspaceId, runId: operationId }, cancel: true },
  ]);
  release();
  await Promise.all(harness.state.tasks);
  assert.equal(harness.state.diagnostics.length, 2);
  assert.equal(harness.state.acknowledgements, 0);
});
