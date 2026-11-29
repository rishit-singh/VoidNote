import assert from "node:assert/strict";
import { test } from "node:test";
import { asSchema } from "ai";
import { z } from "zod";

import type {
  ResearchAgentScope,
  ResearchAgentServices,
} from "../../src/contracts/research/execution";
import { researchWorkflowCandidateSchema } from "../../src/contracts/research/workflow";
import {
  boundResearchModelContext,
  researchModelInputBound,
} from "../../src/ai/research/agent/context";
import { createResearchWorkflowTools } from "../../src/ai/research/agent/tools";
import {
  createResearchAgentTools,
  type ResearchAgentToolPorts,
} from "../../src/server/research/tool-operations";
import { researchWorkflowReadInputSchema } from "../../src/contracts/research/workflow";

type ModelParams = Parameters<typeof boundResearchModelContext>[0];

const policy = {
  maxInputTokens: 64_000,
  maxOutputTokens: 8000,
  contextWindowTokens: 128_000,
};

function request(pages: string[]): ModelParams {
  return {
    prompt: [
      { role: "system", content: "Answer all admitted questions using exact source excerpts." },
      { role: "user", content: [{ type: "text", text: "Investigate the supplied sources." }] },
      ...pages.flatMap((text, index): ModelParams["prompt"] => [
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "Private model reasoning. ".repeat(1000) },
            { type: "text", text: "I will read another passage. ".repeat(100) },
            {
              type: "tool-call",
              toolCallId: `read-${index}`,
              toolName: "evidence_read",
              input: { reads: [{ sourceId: "snapshot-1", startOffset: index * 4000 }] },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: `read-${index}`,
              toolName: "evidence_read",
              output: {
                type: "json",
                value: [
                  {
                    ok: true,
                    source: { sourceId: "snapshot-1", digest: "immutable-digest" },
                    startOffset: index * 4000,
                    endOffset: index * 4000 + text.length,
                    text,
                    totalLength: 100_000,
                    nextOffset: index * 4000 + text.length,
                  },
                ],
              },
            },
          ],
        },
      ]),
    ],
    tools: [
      { type: "function", name: "evidence_read", inputSchema: { type: "object" } },
      { type: "function", name: "think_final_answer", inputSchema: { type: "object" } },
    ],
    toolChoice: { type: "required" },
    maxOutputTokens: policy.maxOutputTokens,
  };
}

void test("six growing steps discard private reasoning without losing tool pairs or evidence", () => {
  const original = request(Array.from({ length: 6 }, () => "Source evidence. ".repeat(200)));
  const before = JSON.stringify(original);
  const bounded = boundResearchModelContext(original, policy, false);

  assert.ok(researchModelInputBound(original) > policy.maxInputTokens);
  assert.ok(researchModelInputBound(bounded) < policy.maxInputTokens);
  assert.equal(JSON.stringify(bounded).includes("Private model reasoning"), false);
  assert.equal(JSON.stringify(bounded).includes("I will read"), false);
  assert.deepEqual(
    bounded.prompt.filter((message) => message.role === "tool"),
    original.prompt.filter((message) => message.role === "tool"),
  );
  assert.equal(bounded.prompt.filter((message) => message.role === "assistant").length, 6);
  assert.equal(
    JSON.stringify(original),
    before,
    "Stored messages and receipt inputs are immutable.",
  );
});

void test("an overflowing actual context closes research with the typed final-answer tool", () => {
  const bounded = boundResearchModelContext(
    request(Array.from({ length: 20 }, () => "e".repeat(4000))),
    policy,
    false,
  );

  assert.deepEqual(bounded.toolChoice, { type: "tool", toolName: "think_final_answer" });
  assert.deepEqual(
    bounded.tools?.map((tool) => tool.name),
    ["think_final_answer"],
  );
  assert.ok(researchModelInputBound(bounded) <= policy.maxInputTokens);
});

void test("real tool schemas and six complete evidence pages retain follow-up tools below 64000", async () => {
  const tools = createResearchWorkflowTools({} as ResearchAgentServices, {} as ResearchAgentScope);
  const original = request(Array.from({ length: 6 }, () => "e".repeat(4000)));
  original.tools = [
    ...(await Promise.all(
      Object.entries(tools).map(async ([name, definition]) => ({
        type: "function" as const,
        name,
        ...(typeof definition.description === "string"
          ? { description: definition.description }
          : {}),
        inputSchema: await asSchema(definition.inputSchema as z.ZodType).jsonSchema,
      })),
    )),
    {
      type: "function",
      name: "think_final_answer",
      inputSchema: await asSchema(researchWorkflowCandidateSchema).jsonSchema,
    },
  ];
  // Remove the fixture's deliberately enormous narration/reasoning so this
  // matches the reviewer's valid evidence-only history.
  for (const message of original.prompt) {
    if (message.role === "assistant") {
      message.content = message.content.filter((part) => part.type === "tool-call");
    }
  }
  assert.ok(researchModelInputBound(original) > policy.maxInputTokens / 2);
  assert.ok(researchModelInputBound(original) < policy.maxInputTokens);
  const bounded = boundResearchModelContext(original, policy, false);

  assert.deepEqual(bounded.tools, original.tools);
  assert.deepEqual(bounded.toolChoice, { type: "required" });
  assert.deepEqual(bounded.prompt, original.prompt);
});

void test("oversized multibyte tool batch fits pinned context with exact prefix offsets", () => {
  const source = "📚".repeat(2000);
  const original = request(Array.from({ length: 12 }, () => source));
  const before = JSON.stringify(original);
  const bounded = boundResearchModelContext(original, policy, false);

  assert.ok(researchModelInputBound(bounded) <= policy.maxInputTokens);
  assert.deepEqual(bounded.toolChoice, { type: "tool", toolName: "think_final_answer" });
  for (const message of bounded.prompt) {
    if (message.role !== "tool") {
      continue;
    }
    for (const part of message.content) {
      assert.equal(part.type, "tool-result");
      if (part.type !== "tool-result" || part.output.type !== "json") {
        assert.fail("Expected a JSON evidence result.");
      }
      const [page] = part.output.value as Array<{
        text: string;
        startOffset: number;
        endOffset: number;
        nextOffset: number;
        contextTruncated: boolean;
        source: { sourceId: string; digest: string };
      }>;

      assert.ok(page);
      assert.ok(page.text.length > 0);
      assert.equal(page.text.length % 2, 0);
      assert.ok(source.startsWith(page.text));
      assert.equal(page.endOffset, page.startOffset + page.text.length);
      assert.equal(page.nextOffset, page.endOffset);
      assert.equal(page.contextTruncated, true);
      assert.deepEqual(page.source, { sourceId: "snapshot-1", digest: "immutable-digest" });
    }
  }
  assert.equal(JSON.stringify(original), before);
});

void test("correction and exhausted research limits force finalization even with small context", () => {
  const original = request(["Exact evidence"]);
  const bounded = boundResearchModelContext(original, policy, true);

  assert.deepEqual(bounded.toolChoice, { type: "tool", toolName: "think_final_answer" });
  assert.ok(JSON.stringify(bounded).includes("Exact evidence"));
});

void test("output reservation and irreducible context fail closed before model admission", () => {
  const original = request(["Evidence"]);
  original.prompt.unshift({ role: "system", content: "x".repeat(10_000) });

  assert.throws(
    () =>
      boundResearchModelContext(
        original,
        {
          maxInputTokens: 64_000,
          maxOutputTokens: 8000,
          contextWindowTokens: 12_000,
        },
        false,
      ),
    /instructions and tool metadata exceed/,
  );
});

void test("real batched read contract advances exact source offsets across repeated short calls", async () => {
  const scope = { sourceUrls: [], questions: [] } as unknown as ResearchAgentScope;
  const source = {
    id: "10000000-0000-4000-8000-000000000001",
    requestedUrl: "https://example.com/source",
    url: "https://example.com/source",
    retrievedAt: "2026-11-29T00:00:00Z",
    digest: "immutable-snapshot",
  };
  const text = Array.from({ length: 6 }, (_, index) => String(index).repeat(4000)).join("");
  const handlers = createResearchAgentTools(
    {
      evidence: {
        read: (_scope, input) =>
          Promise.resolve({
            source,
            startOffset: input.startOffset,
            text: text.slice(input.startOffset, input.startOffset + input.limit),
            totalLength: text.length,
          }),
      },
    } as ResearchAgentToolPorts,
    scope,
    () => "test-operation",
  );
  const tools = createResearchWorkflowTools(
    {
      executeTool: async (
        name: Parameters<ResearchAgentServices["executeTool"]>[0],
        input: unknown,
      ) => {
        assert.equal(name, "evidence_read");
        return handlers.evidence_read(input);
      },
    } as unknown as ResearchAgentServices,
    scope,
  );
  const execute = tools.evidence_read.execute as (
    input: z.infer<typeof researchWorkflowReadInputSchema>,
    context: { toolCallId: string },
  ) => Promise<
    Array<{ ok: boolean; text: string; startOffset: number; nextOffset: number | null }>
  >;
  let nextOffset = 0;
  let collected = "";

  for (let step = 0; step < 3; step += 1) {
    const input = researchWorkflowReadInputSchema.parse({
      reads: [0, 4000].map((delta) => ({
        sourceId: source.id,
        startOffset: nextOffset + delta,
        limit: 4000,
      })),
    });
    const pages = await execute(input, { toolCallId: `read-batch-${step}` });

    for (const page of pages) {
      assert.equal(page.ok, true);
      assert.equal(page.startOffset, collected.length);
      collected += page.text;
    }
    nextOffset = pages.at(-1)!.nextOffset ?? text.length;
  }
  assert.equal(collected, text);
  assert.equal(nextOffset, text.length);
});
