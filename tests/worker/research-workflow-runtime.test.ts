import assert from "node:assert/strict";
import { builtinModules } from "node:module";
import { before, test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";

import { build } from "esbuild";
import { Miniflare, Response, type Request } from "miniflare";
import { z } from "zod";

import { readResearchPolicy } from "../../src/config/research";
import { pinResearchRunPolicy } from "../../src/config/research-runs";
import { researchWorkflowCandidateSchema } from "../../src/contracts/research/workflow";
import type { ResearchAgentScope } from "../../src/contracts/research/agent";
import { readResearchEvidencePassage } from "../../src/server/research/evidence-passages";
import {
  createResearchAgentTools,
  type ResearchAgentToolPorts,
} from "../../src/server/research/tool-operations";

let script: string;
const root = fileURLToPath(new URL("../../", import.meta.url));
const runId = "10000000-0000-4000-8000-000000000002";
const workspaceId = "10000000-0000-4000-8000-000000000001";
const firstQuestionId = "10000000-0000-4000-8000-000000000004";
const secondQuestionId = "10000000-0000-4000-8000-000000000005";

const completeCandidate = {
  answer: "The available evidence did not establish either requested fact.",
  quality: "insufficient-evidence",
  findings: [
    {
      questionId: firstQuestionId,
      outcome: "insufficient-evidence",
      statement: null,
      classification: null,
      explanation: "No retrieved source established the current status.",
      citations: [],
    },
    {
      questionId: secondQuestionId,
      outcome: "insufficient-evidence",
      statement: null,
      classification: null,
      explanation: "No retrieved source established what remains unverified.",
      citations: [],
    },
  ],
  gaps: ["The available source did not contain enough information."],
  stopReason: "insufficient-evidence",
};

const sourceMetadata = {
  sourceId: "10000000-0000-4000-8000-000000000008",
  requestedUrl: "https://example.org/mission",
  url: "https://example.org/mission",
  retrievedAt: "2026-11-01T12:00:00.000Z",
  digest: "a".repeat(64),
};
const sourceStatements = [
  "The rover remains active.",
  "The mission studies sedimentary rocks.",
  "The instrument suite measures atmospheric conditions.",
  "The next scheduled observation is unconfirmed.",
];
const sourceText = sourceStatements.join(" ");
const sourceStartOffset = 24_000;
const snapshotText = "Navigation ".repeat(2400).slice(0, sourceStartOffset) + sourceText;
const seekInput = {
  sourceId: sourceMetadata.sourceId,
  startOffset: 0,
  limit: 1000,
  query: "rover",
};
const soughtPassage = readResearchEvidencePassage(snapshotText, seekInput);
assert.ok(soughtPassage);
const citedQuestions = [
  { id: firstQuestionId, question: "What is the rover status?" },
  { id: secondQuestionId, question: "What does the mission study?" },
  { id: "10000000-0000-4000-8000-000000000009", question: "What does the suite measure?" },
  {
    id: "10000000-0000-4000-8000-000000000010",
    question: "What does the snapshot say about timing?",
  },
];
const citedCandidate = researchWorkflowCandidateSchema.parse({
  answer: sourceText,
  quality: "answered",
  findings: citedQuestions.map((question, index) => {
    const excerpt = sourceStatements[index]!;
    const startOffset = sourceStartOffset + sourceText.indexOf(excerpt);

    return {
      questionId: question.id,
      outcome: "supported",
      statement: excerpt,
      classification: "direct-evidence",
      explanation: "The immutable source passage explicitly states this finding.",
      citations: [
        {
          sourceId: sourceMetadata.sourceId,
          url: sourceMetadata.url,
          excerpt,
          startOffset,
          endOffset: startOffset + excerpt.length,
          retrievedAt: sourceMetadata.retrievedAt,
        },
      ],
    };
  }),
  gaps: [],
  stopReason: "evidence-sufficient",
});
const configuredPolicy = readResearchPolicy({
  RESEARCH_ENABLED: "true",
  RESEARCH_MODEL: "@cf/fixture/research-workflow",
});
assert.ok(configuredPolicy);
const reportPolicy = pinResearchRunPolicy(configuredPolicy, "research-workflow-v3");

before(async () => {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["tests/worker/research-workflow-runtime.fixture.ts"],
    tsconfig: "tsconfig.worker-tests.json",
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    mainFields: ["browser", "module", "main"],
    conditions: ["workerd", "react-server"],
    target: "es2022",
    external: ["node:*", "cloudflare:*"],
    plugins: [
      {
        name: "native-research-operations-fixture",
        setup(builder) {
          builder.onResolve({ filter: /^[a-z_]+$/ }, (args) =>
            builtinModules.includes(args.path)
              ? { path: `node:${args.path}`, external: true }
              : undefined,
          );
          builder.onResolve({ filter: /server\/research\/worker/ }, (args) => {
            if (args.importer.includes("/src/ai/research/agent/")) {
              return { path: `${root}tests/worker/research-workflow-runtime.fixture.ts` };
            }

            return undefined;
          });
        },
      },
    ],
  });

  assert.ok(result.outputFiles[0]);
  script = result.outputFiles[0].text;
});

type CandidateScenario =
  | "coverage"
  | "shape"
  | "invalid-correction"
  | "citation-rejection"
  | "citation-repair"
  | "reference-repair"
  | "repair-capacity";

function usesSourcePassage(scenario: CandidateScenario) {
  return ["shape", "citation-rejection", "citation-repair", "reference-repair"].includes(scenario);
}

function modelResponse(modelOrdinal: number, scenario: CandidateScenario, params: unknown) {
  if (modelOrdinal === 1) {
    if (usesSourcePassage(scenario)) {
      return {
        toolName: "evidence_read",
        toolCallId: "native-evidence-read-1",
        input: {
          reads: [seekInput],
        },
      };
    }

    return {
      toolName: "evidence_lookup",
      toolCallId: "native-evidence-lookup-1",
      input: { query: "current status", limit: 2 },
    };
  }

  if (scenario === "reference-repair" && (modelOrdinal === 2 || modelOrdinal === 3)) {
    const request = z
      .object({
        messages: z.array(
          z.object({ role: z.string(), name: z.string().optional(), content: z.unknown() }),
        ),
      })
      .parse(params);
    const read = request.messages.find(
      ({ role, name }) => role === "tool" && name === "evidence_read",
    );
    assert.ok(read && typeof read.content === "string");
    const [page] = z
      .array(z.object({ passages: z.array(z.object({ ref: z.string(), text: z.string() })) }))
      .parse(JSON.parse(read.content));
    assert.ok(page);
    return {
      toolName: "think_final_answer",
      toolCallId: `think-answer-ref-${modelOrdinal}`,
      input: {
        ...citedCandidate,
        findings: citedCandidate.findings.map((finding, index) => ({
          ...finding,
          citations: finding.citations.map(({ excerpt }) => {
            const passage = page.passages.find(({ text }) => text.includes(excerpt));
            assert.ok(
              passage,
              "Cite the exact excerpt only from the passage beside its issued ref.",
            );
            return {
              ref: modelOrdinal === 2 && index === 0 ? "unissued-ref" : passage.ref,
              excerpt,
            };
          }),
        })),
      },
    };
  }

  if (modelOrdinal === 2) {
    if (scenario === "repair-capacity") {
      const candidate = {
        ...citedCandidate,
        findings: citedCandidate.findings.map(({ citations, ...finding }, index) => ({
          ...finding,
          explanation: `${"A".repeat(10_000)} ${index}`,
          citations: citations.map(({ excerpt }) => ({
            ref: "unissued-ref",
            excerpt,
          })),
        })),
      };
      return {
        toolName: "think_final_answer",
        toolCallId: "think-answer-too-large-to-repair",
        input: candidate,
      };
    }

    if (scenario.startsWith("citation-")) {
      const candidate = structuredClone(citedCandidate);
      candidate.findings[0]!.citations[0]!.excerpt = "A paraphrase not in the saved snapshot.";

      return {
        toolName: "think_final_answer",
        toolCallId: "think-answer-invalid-excerpt",
        input: candidate,
      };
    }

    return {
      toolName: "think_final_answer",
      toolCallId: "think-answer-incomplete",
      input:
        scenario === "coverage"
          ? {
              ...completeCandidate,
              findings: completeCandidate.findings.slice(0, 1),
              answer: "The status remains uncertain.",
            }
          : {
              answer: "A substantive prose answer still needs structured findings.",
              quality: "answered",
            },
    };
  }

  if (modelOrdinal === 3) {
    if (scenario.startsWith("citation-")) {
      return {
        toolName: "think_final_answer",
        toolCallId: "think-answer-citation-correction",
        input: {
          ...citedCandidate,
          quality: scenario === "citation-repair" ? "partial" : "answered",
          gaps: ["The next observation time remains unverified."],
          stopReason: "insufficient-evidence",
        },
      };
    }

    return {
      toolName: "think_final_answer",
      toolCallId: "think-answer-corrected",
      input:
        scenario === "invalid-correction"
          ? '{"answer": "Incomplete report", "quality": "answered", "stopReason": "'
          : scenario === "shape"
            ? citedCandidate
            : completeCandidate,
    };
  }

  throw new Error(`Unexpected model request ${modelOrdinal}.`);
}

function startWorker(t: TestContext, scenario: CandidateScenario = "coverage") {
  const modelCalls: unknown[] = [];
  const toolCalls: Array<{ name: string; input: unknown; operationId: string }> = [];
  const admitted: Array<{ requestId: string; inputTokenBound: number }> = [];
  const settledUsage: Array<{ requestId: string; usage: unknown }> = [];
  const publicationAttempts: Array<{ operationId: string; input: unknown }> = [];
  const committedPublications = new Map<string, unknown>();
  const failureAttempts: unknown[][] = [];
  const unexpected: string[] = [];
  let runStatus = "queued";

  async function outbound(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.origin !== "https://research-workflow-service.test" || request.method !== "POST") {
      unexpected.push(request.url);
      return new Response("Unexpected fixture outbound request", { status: 502 });
    }

    if (url.pathname === "/model") {
      const params: unknown = await request.json();
      modelCalls.push(params);

      return Response.json(modelResponse(modelCalls.length, scenario, params));
    }

    const args = z.array(z.unknown()).parse(await request.json());

    switch (url.pathname) {
      case "/execution":
        return Response.json({
          status: runStatus,
          scope: {
            workspaceId,
            runId,
            actorId: "10000000-0000-4000-8000-000000000003",
            operationId: runId,
            question: "Investigate the current status and evidence limits.",
            questions: usesSourcePassage(scenario)
              ? citedQuestions
              : [
                  { id: firstQuestionId, question: "What is the current status?" },
                  { id: secondQuestionId, question: "What remains unverified?" },
                ],
            noteId: null,
            personId: null,
            sourceUrls: [],
            discoverSources: true,
            timeframe: { mode: "current" },
          },
          policy: {
            version: "research-v1",
            promptVersion: "research-extract-v2",
            provider: "workers-ai",
            sourceProvider: "direct",
            model: "@cf/fixture/research-workflow",
            budgetId: "10000000-0000-4000-8000-000000000006",
            rateVersionId: "10000000-0000-4000-8000-000000000007",
            executionVersion: "research-workflow-v3",
            ...(scenario === "shape" ? { investigatorPromptVersion: "fact-check-v1" } : {}),
            ...(scenario === "reference-repair" || scenario === "repair-capacity"
              ? { investigatorPromptVersion: "fact-check-v2" }
              : {}),
            maxModelSteps: 6,
            maxSearchCalls: 4,
            maxToolCalls: 12,
            scrapeUnitBound: 1,
            reportVersion: "research-report-v1",
            maxQuestions: 4,
            maxSources: 6,
            maxEvidenceBytes: 4_000,
            maxSnapshotAgeDays: 7,
            maxOutputTokens: reportPolicy.maxOutputTokens,
            maxInputTokens: scenario === "repair-capacity" ? 32_000 : 64_000,
            contextWindowTokens: 128_000,
            deadlineMs: 60_000,
            reasoningEffort: "none",
          },
        });
      case "/beginRun":
        runStatus = "running";
        return Response.json(true);
      case "/isCancelled":
        return Response.json(false);
      case "/executeTool": {
        const [name, input, context] = args as [string, unknown, { operationId: string }];
        toolCalls.push({ name, input, operationId: context.operationId });

        if (usesSourcePassage(scenario)) {
          const handlers = createResearchAgentTools(
            {
              evidence: {
                read: (_scope, read) => {
                  assert.equal(read.sourceId, sourceMetadata.sourceId);
                  const passage = readResearchEvidencePassage(snapshotText, read);

                  return Promise.resolve(
                    passage
                      ? {
                          source: { ...sourceMetadata, id: sourceMetadata.sourceId },
                          ...passage,
                        }
                      : { noMatch: true },
                  );
                },
              },
            } as ResearchAgentToolPorts,
            { sourceUrls: [], questions: citedQuestions } as unknown as ResearchAgentScope,
            () => context.operationId,
          );

          return Response.json(await handlers.evidence_read(input));
        }

        return Response.json({
          ok: true,
          evidence: [{ sourceId: "10000000-0000-4000-8000-000000000008" }],
          observation: "Fixture eligible evidence is available but does not cover both questions.",
        });
      }
      case "/publishReport": {
        const [, input, operationId] = args as [unknown, unknown, string];
        publicationAttempts.push({ operationId, input });

        if (scenario.startsWith("citation-") || scenario === "reference-repair") {
          const handlers = createResearchAgentTools(
            {
              evidence: {
                source: () =>
                  Promise.resolve({
                    ...sourceMetadata,
                    id: sourceMetadata.sourceId,
                    text: snapshotText,
                  }),
              },
              publishReport: () => Promise.resolve({ published: true }),
            } as unknown as ResearchAgentToolPorts,
            { sourceUrls: [], questions: citedQuestions } as unknown as ResearchAgentScope,
            () => operationId,
          );
          const validation = await handlers.publish_report(input);

          if (!validation.ok) {
            return Response.json({ published: false, feedback: validation.message });
          }
        }

        const priorReceipt = committedPublications.get(operationId);

        if (priorReceipt) {
          return Response.json(priorReceipt);
        }

        const receipt = {
          published: true,
          receiptId: operationId,
        };
        committedPublications.set(operationId, receipt);
        runStatus = "completed";

        // Simulate the database commit succeeding while the RPC acknowledgement is lost.
        return new Response("Publication acknowledgement was interrupted.", { status: 503 });
      }
      case "/admitModelRequest": {
        const [scope] = args as [{ requestId: string; inputTokenBound: number }];
        admitted.push({ requestId: scope.requestId, inputTokenBound: scope.inputTokenBound });
        return Response.json(null);
      }
      case "/settleUsage": {
        const [scope, usage] = args as [{ requestId: string }, unknown];
        settledUsage.push({ requestId: scope.requestId, usage });
        return Response.json(null);
      }
      case "/failRun":
        failureAttempts.push(args);
        if (runStatus === "running" || runStatus === "queued") {
          runStatus = "failed";
        }
        if (scenario === "citation-rejection" && failureAttempts.length === 1) {
          return new Response("Failure acknowledgement was interrupted.", { status: 503 });
        }
        return Response.json(null);
      default:
        unexpected.push(request.url);
        return new Response("Unexpected service operation", { status: 502 });
    }
  }

  const miniflare = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: "research-workflow-runtime-test",
          compatibilityDate: "2026-11-13",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm", contents: script } },
          },
          exports: {
            ResearchWorkflowAgent: { type: "durable-object", storage: "sqlite" },
            ResearchInvestigationWorkflow: {
              type: "workflow",
              name: "research-investigation-workflow",
            },
          },
          env: {
            RESEARCH_WORKFLOW_AGENT: {
              type: "durable-object",
              worker: "research-workflow-runtime-test",
              exportName: "ResearchWorkflowAgent",
            },
            RESEARCH_INVESTIGATION_WORKFLOW: {
              type: "workflow",
              name: "research-investigation-workflow",
              worker: "research-workflow-runtime-test",
              exportName: "ResearchInvestigationWorkflow",
            },
          },
        },
        dev: { outboundService: { type: "fetcher", handler: outbound } },
      },
    ],
  });

  t.after(async () => {
    await miniflare.dispose();
    assert.deepEqual(unexpected, [], "Native runtime I/O must stay within fixture services.");
  });

  return {
    modelCalls,
    toolCalls,
    admitted,
    settledUsage,
    publicationAttempts,
    committedPublications,
    failureAttempts,
    runStatus: () => runStatus,
    async dispatch(path: string) {
      const response = await miniflare.dispatchFetch(`https://fixture.test${path}`);
      const body: unknown = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));

      return body;
    },
    async settled() {
      let last: unknown;

      for (let attempt = 0; attempt < 600; attempt += 1) {
        last = await this.dispatch("/inspect");
        const inspection = last as {
          workflow: { status: string; output?: unknown };
          agent: { submissions: Array<{ status: string }> };
        };
        const workflowStatus = inspection.workflow.status;

        if (["complete", "errored", "terminated"].includes(workflowStatus)) {
          return inspection;
        }

        await setTimeout(25);
      }

      assert.fail(`Research Workflow did not settle: ${JSON.stringify(last)}`);
    },
  };
}

void test(
  "reference-pinned Workflow repairs an unissued ref and publishes canonical citations with one receipt",
  { timeout: 60_000 },
  async (t) => {
    const worker = startWorker(t, "reference-repair");
    await worker.dispatch("/start");
    const result = await worker.settled();
    assert.equal(result.workflow.status, "complete", JSON.stringify(result));
    assert.deepEqual(
      worker.toolCalls.map(({ name }) => name),
      ["evidence_read"],
    );
    assert.equal(worker.modelCalls.length, 3);
    for (const call of worker.modelCalls) {
      const request = call as {
        tools: Array<{ function: { name: string } }>;
      };
      assert.ok(request.tools.every(({ function: tool }) => tool.name !== "record_findings"));
    }
    const correction = JSON.stringify(worker.modelCalls[2]);
    assert.ok(correction.includes("Candidate repair data"));
    assert.ok(correction.includes("unissued-ref"));
    assert.ok(correction.includes(sourceStatements[1]!));
    assert.ok(
      correction.includes("The rover remains active."),
      "The valid sibling's issued passage remains available to the correction.",
    );
    assert.equal(worker.admitted.length, 3);
    assert.equal(worker.settledUsage.length, 3);
    assert.equal(worker.publicationAttempts.length, 2);
    assert.deepEqual(worker.publicationAttempts[0]?.input, citedCandidate);
    assert.deepEqual(worker.publicationAttempts[1], worker.publicationAttempts[0]);
    assert.equal(worker.committedPublications.size, 1);
  },
);

void test(
  "oversized self-contained repair fails as capacity before correction admission",
  { timeout: 60_000 },
  async (t) => {
    const worker = startWorker(t, "repair-capacity");
    await worker.dispatch("/start");
    const result = await worker.settled();

    assert.equal(result.workflow.status, "errored", JSON.stringify(result));
    assert.equal(worker.modelCalls.length, 2, "No correction provider request is submitted.");
    assert.equal(worker.admitted.length, 2, "The rejected correction is never admitted.");
    assert.equal(worker.settledUsage.length, 2);
    assert.equal(worker.publicationAttempts.length, 0);
    assert.equal(worker.runStatus(), "failed");
    assert.equal(worker.failureAttempts.length, 1);
    assert.match(String(worker.failureAttempts[0]?.[1]), /pinned model context limit/u);
  },
);

void test(
  "native ThinkWorkflow runs tools, corrects incomplete typed output, and retries publication without inference replay",
  { timeout: 60_000 },
  async (t) => {
    const worker = startWorker(t);

    assert.deepEqual(await worker.dispatch("/start"), { workflowId: runId });
    assert.deepEqual(await worker.dispatch("/start"), { workflowId: runId });

    const result = await worker.settled();

    assert.equal(result.workflow.status, "complete", JSON.stringify(result));
    assert.deepEqual(result.workflow.output, { published: true });
    assert.deepEqual(
      worker.toolCalls.map(({ name }) => name),
      ["evidence_lookup"],
    );
    assert.equal(worker.modelCalls.length, 3);
    assert.equal(worker.admitted.length, 3);
    assert.equal(worker.settledUsage.length, 3);
    assert.deepEqual(
      worker.settledUsage.map(({ requestId }) => requestId).sort(),
      worker.admitted.map(({ requestId }) => requestId).sort(),
    );

    assert.ok(
      JSON.stringify(worker.modelCalls[1]).includes(
        "Fixture eligible evidence is available but does not cover both questions.",
      ),
      "Think's next model call receives the actual result from its executed evidence tool.",
    );
    assert.ok(
      JSON.stringify(worker.modelCalls[2]).includes(
        `Missing a finding for admitted question ${secondQuestionId}: What remains unverified?`,
      ),
      "The correction prompt includes deterministic application coverage feedback.",
    );

    assert.equal(worker.publicationAttempts.length, 2);
    assert.equal(worker.committedPublications.size, 1);
    assert.equal(
      worker.publicationAttempts[0]?.operationId,
      worker.publicationAttempts[1]?.operationId,
      "A transient publication acknowledgement retries the exact application operation.",
    );
    assert.deepEqual(
      worker.publicationAttempts[1]?.input,
      completeCandidate,
      "The corrected typed candidate, not the incomplete draft, is published.",
    );
  },
);

void test(
  "native ThinkWorkflow repairs completed final-tool arguments that omit required report fields",
  { timeout: 60_000 },
  async (t) => {
    const worker = startWorker(t, "shape");

    await worker.dispatch("/start");
    const result = await worker.settled();

    assert.equal(result.workflow.status, "complete", JSON.stringify(result));
    assert.deepEqual(result.workflow.output, { published: true });
    assert.equal(worker.modelCalls.length, 3);
    assert.equal(worker.admitted.length, 3);
    assert.equal(worker.settledUsage.length, 3);
    const firstRequest = worker.modelCalls[0] as {
      messages: Array<{ role: string; content: string }>;
      tools: Array<{ function: { name: string; parameters: { required: string[] } } }>;
    };
    const system = firstRequest.messages.find((message) => message.role === "system");
    assert.ok(system);
    assert.ok(!system.content.includes(firstQuestionId));
    assert.ok(
      firstRequest.messages.some(
        (message) => message.role === "user" && message.content.includes(firstQuestionId),
      ),
    );
    const finalTool = firstRequest.tools.find(
      (entry) => entry.function.name === "think_final_answer",
    );

    assert.deepEqual(finalTool?.function.parameters.required, [
      "answer",
      "quality",
      "findings",
      "gaps",
      "stopReason",
    ]);
    assert.ok(
      JSON.stringify(worker.modelCalls[2]).includes("An answer/quality-only object is invalid."),
      "A completed but schema-invalid Think result reaches the one correction turn.",
    );
    const correctionRequest = worker.modelCalls[2] as {
      max_tokens: number;
      messages: Array<{ role: string; name?: string; content: string }>;
      tools: Array<{ function: { name: string } }>;
    };
    const evidenceMessage = correctionRequest.messages.find(
      (message) => message.role === "tool" && message.name === "evidence_read",
    );

    assert.ok(evidenceMessage, "The correction turn inherits the completed evidence tool result.");
    const repair = correctionRequest.messages.findLast((message) => message.role === "user");
    assert.ok(repair);
    for (const { id, question } of citedQuestions) {
      assert.ok(repair.content.includes(id));
      assert.ok(repair.content.includes(question));
    }
    assert.ok(!repair.content.includes("Investigate the current status and evidence limits."));
    assert.deepEqual(JSON.parse(evidenceMessage.content), [
      {
        ok: true,
        source: sourceMetadata,
        startOffset: soughtPassage.startOffset,
        endOffset: soughtPassage.startOffset + soughtPassage.text.length,
        totalLength: snapshotText.length,
        nextOffset: null,
        truncated: false,
        text: soughtPassage.text,
        matchOffset: soughtPassage.matchOffset,
      },
    ]);
    assert.ok(soughtPassage.startOffset > 20_000, "Literal seek skips the navigation prefix.");
    assert.deepEqual(worker.toolCalls[0]?.input, seekInput);
    for (const finding of citedCandidate.findings) {
      for (const citation of finding.citations) {
        assert.equal(
          snapshotText.slice(citation.startOffset, citation.endOffset),
          citation.excerpt,
        );
        assert.equal(citation.sourceId, sourceMetadata.sourceId);
        assert.equal(citation.retrievedAt, sourceMetadata.retrievedAt);
      }
    }
    assert.deepEqual(
      correctionRequest.tools.map((entry) => entry.function.name),
      ["think_final_answer"],
      "Correction uses inherited evidence and cannot run fresh research tools.",
    );
    for (const request of worker.modelCalls) {
      assert.equal(
        (request as { max_tokens: number }).max_tokens,
        8192,
        "The pinned SDK maxOutputTokens reaches Workers AI as max_tokens.",
      );
    }
    assert.deepEqual(
      worker.toolCalls.map(({ name }) => name),
      ["evidence_read"],
    );
    assert.equal(worker.publicationAttempts.length, 2);
    assert.equal(worker.committedPublications.size, 1);
    assert.deepEqual(worker.publicationAttempts[0]?.input, citedCandidate);
    assert.equal(
      worker.publicationAttempts[0]?.operationId,
      worker.publicationAttempts[1]?.operationId,
    );
  },
);

void test(
  "native ThinkWorkflow never parses or publishes truncated JSON returned by its one repair",
  { timeout: 60_000 },
  async (t) => {
    const worker = startWorker(t, "invalid-correction");

    await worker.dispatch("/start");
    const result = await worker.settled();

    assert.equal(result.workflow.status, "errored", JSON.stringify(result));
    assert.equal(worker.modelCalls.length, 3);
    assert.equal(worker.publicationAttempts.length, 0);
    assert.equal(worker.committedPublications.size, 0);
    assert.equal(worker.runStatus(), "failed", "Failure is acknowledged before Workflow exit.");
    assert.equal(worker.failureAttempts.length, 1);
  },
);

void test(
  "rejected citation correction acknowledges failure immediately and retries only its lost acknowledgement",
  { timeout: 60_000 },
  async (t) => {
    const worker = startWorker(t, "citation-rejection");
    await worker.dispatch("/start");
    const result = await worker.settled();

    assert.equal(result.workflow.status, "errored", JSON.stringify(result));
    assert.equal(worker.runStatus(), "failed");
    assert.equal(worker.failureAttempts.length, 2);
    assert.deepEqual(worker.failureAttempts[0], worker.failureAttempts[1]);
    assert.equal(worker.modelCalls.length, 3, "Failure persistence must not replay inference.");
    assert.equal(worker.admitted.length, 3);
    assert.equal(worker.settledUsage.length, 3);
    assert.equal(worker.publicationAttempts.length, 2);
    assert.equal(worker.committedPublications.size, 0);
    assert.ok(JSON.stringify(worker.modelCalls[2]).includes("excerpt-not-found"));
    assert.ok(JSON.stringify(worker.modelCalls[2]).includes("Never delete a semantic gap"));
    assert.ok(JSON.stringify(worker.modelCalls[2]).includes("one contiguous substring"));
    assert.deepEqual(
      worker.toolCalls.map(({ name }) => name),
      ["evidence_read"],
    );
  },
);

void test(
  "citation repair can publish partial quality with a preserved semantic gap and exact source citations",
  { timeout: 60_000 },
  async (t) => {
    const worker = startWorker(t, "citation-repair");
    await worker.dispatch("/start");
    const result = await worker.settled();

    assert.equal(result.workflow.status, "complete", JSON.stringify(result));
    assert.equal(worker.runStatus(), "completed");
    assert.equal(worker.failureAttempts.length, 0);
    assert.equal(worker.modelCalls.length, 3);
    assert.equal(worker.publicationAttempts.length, 3);
    assert.equal(worker.committedPublications.size, 1);
    assert.deepEqual(worker.publicationAttempts[1]?.input, {
      ...citedCandidate,
      quality: "partial",
      gaps: ["The next observation time remains unverified."],
      stopReason: "insufficient-evidence",
    });
    assert.equal(
      worker.publicationAttempts[1]?.operationId,
      worker.publicationAttempts[2]?.operationId,
    );
  },
);
