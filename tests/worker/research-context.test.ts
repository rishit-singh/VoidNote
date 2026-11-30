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
import {
  researchWorkflowAssignmentPrompt,
  researchWorkflowInstructions,
} from "../../src/ai/research/agent/instructions";
import {
  pinResearchRunPolicy,
  PROFILE_RESEARCH_MAX_QUESTIONS,
} from "../../src/config/research-runs";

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

void test("both investigator pins retain six complete evidence pages and follow-up tools for a full personal batch", async (t) => {
  const noteId = crypto.randomUUID();
  const personId = crypto.randomUUID();
  const snapshotId = crypto.randomUUID();
  const questions = Array.from({ length: PROFILE_RESEARCH_MAX_QUESTIONS }, (_, i) => ({
    id: crypto.randomUUID(),
    key: `r${i + 1}`,
    maxAgeDays: 7,
    question: `Did Morgan conduct inspection ${i + 1} at the north bridge in June?`,
  }));
  const claims = questions.map(({ key, question }, i) => ({
    key,
    statement: question,
    personKeys: ["p1"],
    citations: [
      {
        evidenceId: crypto.randomUUID(),
        quote: `According to the log, Morgan conducted inspection ${i + 1} at the north bridge in June.`,
      },
    ],
  }));
  const details = claims.map(({ statement, citations }) => ({ text: statement, citations }));
  const scope: ResearchAgentScope = {
    noteId,
    personId,
    runId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    actorId: crypto.randomUUID(),
    operationId: "fixture",
    question: "Check the selected inspection claims for Morgan.",
    questions,
    sourceUrls: [],
    discoverSources: true,
    timeframe: { mode: "historical" },
    summaryContext: {
      snapshotId,
      claims,
      summary: {
        id: crypto.randomUUID(),
        noteId,
        jobId: crypto.randomUUID(),
        version: 1,
        snapshotId,
        source: {
          noteId,
          recordingId: crypto.randomUUID(),
          runId: crypto.randomUUID(),
          generation: 1,
        },
        analysis: {
          quickSummary: [
            {
              text: "The interview described Morgan's inspection history.",
              citations: claims[0]!.citations,
            },
          ],
          detailedSummary: details,
          keywords: ["inspection"],
          decisions: [],
          nextSteps: [],
          keyMoments: [],
          participants: [],
          engagement: { observations: [], limitations: [] },
          agendaAssessment: [],
          memoryCandidates: [],
          overlapFindings: [],
          uncertainties: [],
        },
        provenance: {
          model: "fixture",
          promptVersion: "summary-v12",
          schemaVersion: "summary-v1",
          policyVersion: "summary-proof-v1",
        },
        createdAt: "2026-11-01T12:00:00Z",
      },
    },
  };
  const legacy = pinResearchRunPolicy(
    {
      version: "research-v1",
      promptVersion: "research-extract-v2",
      provider: "workers-ai",
      model: "fixture",
      maxQuestions: questions.length,
    },
    "research-workflow-v3",
  );
  const current = pinResearchRunPolicy({ ...legacy, investigatorPromptVersion: "fact-check-v1" });
  const tools = createResearchWorkflowTools({} as ResearchAgentServices, scope);
  const original = request(
    Array.from({ length: 6 }, (_, i) =>
      `Morgan signed inspection record ${i + 1} on June 2.`.padEnd(4000, "."),
    ),
  );
  original.maxOutputTokens = legacy.maxOutputTokens;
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
  for (const pinned of [legacy, current]) {
    const assignment = researchWorkflowAssignmentPrompt(scope, pinned);
    const system = researchWorkflowInstructions(scope, pinned);
    if (pinned.investigatorPromptVersion) {
      const data = JSON.parse(assignment.split("\n")[1]!) as Pick<
        ResearchAgentScope,
        "summaryContext"
      > & { assignment: string };
      assert.deepEqual(data.summaryContext, scope.summaryContext);
      assert.equal(data.assignment, scope.question);
      assert.ok(!system.includes(snapshotId));
      assert.ok(!system.includes(claims[0]!.citations[0]!.quote));
    }
    original.prompt[0] = { role: "system", content: system };
    original.prompt[1] = { role: "user", content: [{ type: "text", text: assignment }] };
    const bound = researchModelInputBound(original);
    t.diagnostic(`${pinned.investigatorPromptVersion ?? "legacy"} input bound: ${bound}`);
    assert.ok(bound > pinned.maxInputTokens / 2 && bound < pinned.maxInputTokens);
    const bounded = boundResearchModelContext(original, pinned, false);
    assert.deepEqual(bounded.tools, original.tools);
    assert.deepEqual(bounded.toolChoice, { type: "required" });
    assert.deepEqual(bounded.prompt, original.prompt);
  }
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
