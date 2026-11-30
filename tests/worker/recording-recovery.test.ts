import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import { build } from "esbuild";

void test("the recording dispatcher recovers configuration loss between dispatch and claim without a browser", async () => {
  const key = { workspaceId: crypto.randomUUID(), runId: crypto.randomUUID() };
  let claims = 0;
  let creates = 0;
  let restarts = 0;
  let dispatchReceipts = 0;
  let configurationRestored = false;
  let pausedWorkspaceId = key.workspaceId;
  let workflowOutput = "configuration_unavailable";
  let status = "queued";
  let jobId: string | null = null;
  const providerRequests: string[] = [];
  const turns = [{ start: 0, end: 1, speaker: "S", text: "Recovered audio." }];
  const artifacts = new Map<string, string>();
  const env = {
    APP_URL: "https://voidnote.test",
    RECORDING_CAPABILITY_SECRET: "test-capability-key".repeat(2),
    PYANNOTE_API_KEY: "",
    HYPERDRIVE: { connectionString: "unused" },
    RECORDING_ARTIFACTS: {
      put: (path: string, raw: string) => artifacts.set(path, raw),
      get: (path: string) => ({ body: artifacts.get(path) }),
    },
    PROCESS_RECORDING: {
      createBatch({ instances }: { instances: unknown[] }) {
        assert.deepEqual(instances, [{ id: key.runId, params: key }]);
        creates++;
        return creates === 1
          ? { created: [{ id: key.runId }], errors: [] }
          : { created: [], errors: [{ id: key.runId, code: 10405 }] };
      },
      get(id: string) {
        assert.equal(id, key.runId);
        return {
          status: () => ({
            status: "complete",
            output: { ...key, workspaceId: pausedWorkspaceId, status: workflowOutput },
          }),
          restart: () => {
            restarts++;
          },
        };
      },
    },
  };
  const repo = {
    pendingDispatch: (canSubmit: boolean) => (canSubmit || jobId ? [{ ...key, status }] : []),
    execution: () => ({ run: { status, providerJobId: jobId } }),
    publish(workspaceId: string, runId: string, path: string, recovered: unknown) {
      assert.deepEqual({ workspaceId, runId }, key);
      assert.ok(artifacts.has(path));
      assert.deepEqual(recovered, turns);
      status = "succeeded";
    },
    status: (_workspaceId: string, _runId: string, next: string) => {
      status = next;
    },
    dispatched: () => {
      dispatchReceipts++;
    },
    claimSubmission() {
      assert.ok(configurationRestored);
      claims++;
      return { submit: false, run: { status: "succeeded" } };
    },
  };
  const bundle = await build({
    entryPoints: ["recording-workflow.ts"],
    platform: "node",
    format: "cjs",
    write: false,
    bundle: true,
    packages: "external",
    external: ["./src/server/recording-database"],
  });
  const require = createRequire(import.meta.url);
  const bundledModule = { exports: {} };
  const evaluate = compileFunction(bundle.outputFiles[0]!.text, [
    "require",
    "module",
    "exports",
    "fetch",
  ]) as (...args: unknown[]) => void;
  evaluate(
    (name: string) => {
      if (name === "cloudflare:workers")
        return {
          WorkflowEntrypoint: class {
            env = env;
          },
        };
      if (name === "./src/server/recording-database")
        return {
          withRecordingDatabase: (_url: string, work: (db: typeof repo) => unknown) => work(repo),
        };
      return require(name) as unknown;
    },
    bundledModule,
    bundledModule.exports,
    (url: string, init: RequestInit) => {
      providerRequests.push(init.method ?? "GET");
      assert.ok(url.endsWith("/jobs/existing-job"));
      return Response.json({
        jobId,
        status: "succeeded",
        output: { turnLevelTranscription: turns },
      });
    },
  );
  const api = bundledModule.exports as {
    dispatchRecordingOutbox: (environment: typeof env) => Promise<void>;
    RecordingProcessingWorkflow: new () => {
      run: (
        event: { payload: typeof key },
        workflowStep: typeof step,
      ) => Promise<{ status: string }>;
    };
  };
  type Work = () => Promise<unknown>;
  const step = {
    do: (_name: string, options: Record<string, unknown> | Work, work?: Work) =>
      typeof options === "function" ? options() : work!(),
  };
  await api.dispatchRecordingOutbox(env);
  assert.equal(creates, 0);
  assert.equal(dispatchReceipts, 0);
  env.PYANNOTE_API_KEY = "fixture";
  await api.dispatchRecordingOutbox(env);
  assert.equal(creates, 1);
  const workflow = new api.RecordingProcessingWorkflow();
  env.RECORDING_CAPABILITY_SECRET = "";
  assert.equal((await workflow.run({ payload: key }, step)).status, "configuration_unavailable");
  assert.equal(claims, 0);
  env.RECORDING_CAPABILITY_SECRET = "restored-capability-key".repeat(2);
  configurationRestored = true;
  pausedWorkspaceId = crypto.randomUUID();
  await api.dispatchRecordingOutbox(env);
  assert.equal(restarts, 0);
  pausedWorkspaceId = key.workspaceId;
  await api.dispatchRecordingOutbox(env);
  assert.equal(restarts, 1);
  assert.equal((await workflow.run({ payload: key }, step)).status, "succeeded");
  assert.equal(claims, 1);

  // A restarted run already has a job. Neither broken signing configuration nor
  // missing provider credentials should consume another claim or abandon that job.
  status = "submitted";
  jobId = "existing-job";
  env.PYANNOTE_API_KEY = "";
  env.RECORDING_CAPABILITY_SECRET = "";
  workflowOutput = (await workflow.run({ payload: key }, step)).status;
  assert.equal(workflowOutput, "observation_deferred");
  assert.deepEqual(providerRequests, []);
  env.PYANNOTE_API_KEY = "restored-provider-key";
  await api.dispatchRecordingOutbox(env);
  assert.equal(restarts, 2);
  assert.equal((await workflow.run({ payload: key }, step)).status, "succeeded");
  assert.equal(status, "succeeded");
  assert.deepEqual(providerRequests, ["GET"]);
  assert.equal(claims, 1);
});
