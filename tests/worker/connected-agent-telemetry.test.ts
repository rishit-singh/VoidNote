import assert from "node:assert/strict";
import { test } from "node:test";
import { generateText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { createAgentTelemetry } from "../../src/telemetry/agent";

const payload = z.object({
  resourceSpans: z.array(
    z.object({
      scopeSpans: z.array(
        z.object({
          spans: z.array(
            z.object({
              traceId: z.string(),
              spanId: z.string(),
              parentSpanId: z.string().optional(),
              attributes: z.array(
                z.object({
                  key: z.string(),
                  value: z.object({ stringValue: z.string().optional() }),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
});

void test("the model's pending placeholder reaches the collector before its response, under the accepted request", async (t) => {
  const bodies: string[] = [];
  const modelPending = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = await new Response(init.body).text();
    bodies.push(body);
    for (const span of payload
      .parse(JSON.parse(body))
      .resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))) {
      if (
        span.attributes.some(
          (a) => a.key === "gen_ai.operation.name" && a.value.stringValue === "chat",
        ) &&
        span.attributes.some((a) => a.value.stringValue === "pending_span")
      )
        modelPending.resolve();
    }
    return Response.json({});
  });
  const parentId = "a".repeat(16),
    traceId = "b".repeat(32);
  const adapter = createAgentTelemetry(
    {
      LOGFIRE_CAPTURE_CONTENT: "true",
      LOGFIRE_BASE_URL: "https://collector.test",
      LOGFIRE_TOKEN: "test-token",
    },
    {
      agentName: "Assistant",
      workspaceId: "workspace",
      traceContext: { traceparent: `00-${traceId}-${parentId}-01` },
    },
  );
  assert.ok(adapter);
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      await modelPending.promise;
      return {
        content: [{ type: "text", text: "saved answer" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 2, text: 2, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
  await generateText({
    model,
    prompt: "what happened?",
    telemetry: adapter.options,
    abortSignal: AbortSignal.timeout(5_000),
  });
  await adapter.flush();
  const spans = bodies
    .flatMap((body) =>
      payload
        .parse(JSON.parse(body))
        .resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)),
    )
    .filter((s) => !s.attributes.some((a) => a.value.stringValue === "pending_span"));
  assert.ok(spans.length >= 3);
  assert.ok(spans.every((s) => s.traceId === traceId));
  assert.equal(
    spans.find((s) => s.attributes.some((a) => a.value.stringValue === "invoke_agent"))
      ?.parentSpanId,
    parentId,
  );
  assert.match(bodies.join(""), /saved answer/);
});
