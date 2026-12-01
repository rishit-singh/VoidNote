import assert from "node:assert/strict";
import { builtinModules } from "node:module";
import { test } from "node:test";
import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";
import { randomUUID } from "node:crypto";
import { createAssistantRepository } from "../../src/db/assistant";
import {
  assistantOutputLeaseSchema,
  assistantOutputV2FrameSchema,
} from "../../src/contracts/assistant/output";

void test(
  "production assistant composition mints leases and opens output through real SQL services",
  { skip: !process.env.TEST_DATABASE_URL, timeout: 30_000 },
  async (t) => {
    const database = await import("../db/fixture");
    await database.setupDatabase();
    const cleanup: { worker?: Miniflare } = {};
    t.after(async () => {
      await cleanup.worker?.dispose();
      await database.teardownDatabase();
    });
    const owner = await database.workspace();
    const assistant = createAssistantRepository(database.db);
    const thread = await assistant.openThread(
      owner.principal,
      owner.workspaceId,
      randomUUID(),
      null,
    );
    const turnId = randomUUID();
    await assistant.requestTurn(
      owner.principal,
      owner.workspaceId,
      thread.id,
      turnId,
      "Composition fixture",
      {},
    );
    await assistant.cancelTurn(owner.principal, owner.workspaceId, turnId);
    const bundle = await build({
      absWorkingDir: fileURLToPath(new URL("../../", import.meta.url)),
      entryPoints: ["tests/worker/assistant-composition.fixture.ts"],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      mainFields: ["browser", "module", "main"],
      conditions: ["workerd", "react-server"],
      external: ["node:*", "cloudflare:*"],
      alias: { postgres: "./node_modules/postgres/src/index.js" },
      target: "es2022",
      minify: true,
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
    const worker = new Miniflare({
      host: "127.0.0.1",
      port: 0,
      cf: false,
      telemetry: { enabled: false },
      workers: [
        {
          config: {
            name: "assistant-composition-test",
            compatibilityDate: "2026-11-13",
            compatibilityFlags: ["nodejs_compat"],
            manifest: {
              mainModule: "worker.js",
              modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0]!.text } },
            },
            exports: { AssistantAgent: { type: "durable-object", storage: "sqlite" } },
            env: {
              ASSISTANT_ENABLED: { type: "text", value: "false" },
              APP_URL: { type: "text", value: "https://fixture.test" },
              LOGFIRE_TOKEN: { type: "text", value: "fixture" },
              LOGFIRE_BASE_URL: { type: "text", value: "https://telemetry.fixture.test" },
              HYPERDRIVE: {
                type: "json",
                value: { connectionString: process.env.TEST_DATABASE_URL! },
              },
              ASSISTANT_AGENT: {
                type: "durable-object",
                worker: "assistant-composition-test",
                exportName: "AssistantAgent",
              },
            },
          },
          dev: {
            outboundService: {
              type: "fetcher",
              handler: (request) => {
                assert.equal(
                  request.url,
                  "https://telemetry.fixture.test/v1/traces",
                  "no provider requests are permitted",
                );
                return new Response(null, { status: 200 });
              },
            },
          },
        },
      ],
    });
    cleanup.worker = worker;
    const query = new URLSearchParams({
      workspaceId: owner.workspaceId,
      threadId: thread.id,
      actorId: owner.principal.id,
      turnId,
    });
    const response = await worker.dispatchFetch(`https://fixture.test/lease?${query.toString()}`);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assistantOutputLeaseSchema.parse(JSON.parse(body));
    const active = await worker.dispatchFetch(`https://fixture.test/active?${query.toString()}`);
    const activeBody = await active.text();
    assert.equal(active.status, 200, activeBody);
    const lease = assistantOutputLeaseSchema.parse(JSON.parse(activeBody));
    const socketQuery = new URLSearchParams({
      workspaceId: owner.workspaceId,
      threadId: thread.id,
    });
    const output = await worker.dispatchFetch(
      `https://fixture.test/api/assistant/output?${socketQuery.toString()}`,
      {
        headers: {
          upgrade: "websocket",
          origin: "https://fixture.test",
          "sec-websocket-protocol": `voidnote-output-v2, ${lease.ticket}`,
        },
      },
    );
    assert.equal(output.status, 101);
    const socket = output.webSocket;
    assert.ok(socket);
    const frame = new Promise<unknown>((resolve, reject) => {
      socket.addEventListener(
        "message",
        (event) => {
          assert.equal(typeof event.data, "string");
          resolve(JSON.parse(event.data as string));
        },
        {
          once: true,
        },
      );
      socket.addEventListener(
        "close",
        () => reject(new Error("Output closed before its terminal frame")),
        { once: true },
      );
    });
    socket.accept();
    socket.send(JSON.stringify({ type: "resume", connectionId: randomUUID().replaceAll("-", "") }));
    assert.deepEqual(assistantOutputV2FrameSchema.parse(await frame), {
      type: "terminal",
      turnId,
      status: "cancelled",
    });
    socket.close(1000, "Test complete");
  },
);
