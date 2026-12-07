import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { compileFunction } from "node:vm";

import { build } from "esbuild";

void test("scheduled failure waits for independent dispatch lanes before rejecting", async () => {
  const bundled = await build({
    entryPoints: ["worker.ts"],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    plugins: [
      {
        name: "scheduled-boundaries",
        setup(builder) {
          builder.onResolve({ filter: /^\./ }, (args) =>
            args.kind === "entry-point" ? undefined : { path: args.path, external: true },
          );
        },
      },
    ],
  });
  const sibling = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const failure = new Error("event dispatcher unavailable");
  const reported: unknown[] = [];
  const finished: string[] = [];
  const done = (name: string) => () => {
    finished.push(name);
    return Promise.resolve();
  };
  const dependencies: Record<string, object> = {
    "./.open-next/worker.js": { default: {} },
    "./src/telemetry/worker": { instrumentWorker: (handler: unknown) => handler },
    "./src/telemetry/operations": {
      traceOperation: (_name: string, work: () => unknown) => work(),
    },
    "./src/telemetry/diagnostics": {
      reportDiagnostic: ({ error }: { error: unknown }) => reported.push(error),
    },
    "./src/events": { dispatchApplicationEvents: () => Promise.reject(failure) },
    "./recording-workflow": {
      dispatchRecordingOutbox: async () => {
        started.resolve();
        await sibling.promise;
        finished.push("recording");
      },
    },
    "./src/ai/summary": { dispatchSummaryOutbox: done("summary") },
    "./src/ai/assistant-runtime": { dispatchAssistantOutbox: done("assistant") },
    "./src/ai/research": { reconcileResearch: done("legacy") },
    "./src/ai/research/runs": { reconcileResearchRuns: done("research") },
    "./src/ai/assistant-artifacts": { dispatchAssistantArtifacts: done("artifacts") },
    "./src/ai/conversation-summaries": {
      reconcileConversationSummaries: done("conversation"),
    },
    "./src/ai/assistant-output": {},
    "./src/events/activity-output": {},
    "./src/events/activity-hub": {},
    "./src/ai/research/agent-runtime": {},
    "./src/ai/research/agent": {},
    "./src/ai/research/workflow": {},
    "./src/ai/research/runs/workflow": {},
  };
  const bundledModule = { exports: {} as { default: { scheduled: () => Promise<void> } } };
  const load = (name: string) => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  };
  const evaluate = compileFunction(bundled.outputFiles[0]!.text, [
    "require",
    "module",
    "exports",
  ]) as (
    require: (name: string) => unknown,
    module: { exports: unknown },
    exports: unknown,
  ) => void;
  evaluate(load, bundledModule, bundledModule.exports);
  let settled = false;
  const invocation = bundledModule.exports.default.scheduled().finally(() => {
    settled = true;
  });
  const rejection = assert.rejects(invocation, (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [failure]);
    return true;
  });
  try {
    await started.promise;
    await setImmediate();
    assert.deepEqual(reported, [failure]);
    assert.equal(settled, false, "failed lane must not end the scheduled invocation early");
  } finally {
    sibling.resolve();
    await rejection;
  }
  assert.ok(finished.includes("recording"));
  assert.equal(finished.length, 7);
});
