import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

import { readResearchPolicy } from "../../src/config/research";
import {
  pinResearchRunPolicy,
  readResearchRunPolicy,
  researchRunPolicySchema,
} from "../../src/config/research-runs";
import {
  researchWorkflowAssignmentPrompt,
  researchWorkflowInstructions,
} from "../../src/ai/research/agent/instructions";
import type { ResearchAgentScope } from "../../src/contracts/research/agent";

const execution = z.object({
  executionVersion: researchRunPolicySchema.shape.executionVersion,
  maxModelSteps: researchRunPolicySchema.shape.maxModelSteps,
  maxSearchCalls: researchRunPolicySchema.shape.maxSearchCalls,
  maxToolCalls: researchRunPolicySchema.shape.maxToolCalls,
});

void test("only newly configured V3 runs pin the editor; persisted policies retain the original renderer", () => {
  const env = {
    RESEARCH_ENABLED: "true",
    RESEARCH_MODEL: "fixture",
    RESEARCH_AGENT_ENABLED: "true",
    RESEARCH_INVESTIGATION_WORKFLOW: {},
    RESEARCH_WORKFLOW_AGENT: {},
    RESEARCH_RUN_WORKFLOW: {},
    AI: {},
    HYPERDRIVE: {},
  };
  const current = readResearchRunPolicy(env);
  assert.ok(current);
  assert.equal(current.investigatorPromptVersion, "fact-check-v2");
  assert.equal(current.executionVersion, "research-workflow-v3");
  const v1 = readResearchRunPolicy({ ...env, RESEARCH_AGENT_ENABLED: "false" });
  assert.ok(v1);
  assert.equal(v1.executionVersion, "workflow-v1");
  assert.ok(!("investigatorPromptVersion" in v1));
  const old = pinResearchRunPolicy(v1, "research-workflow-v3");
  assert.ok(!("investigatorPromptVersion" in old));
  assert.equal(
    researchRunPolicySchema.safeParse({ ...current, investigatorPromptVersion: "unknown" }).success,
    false,
  );

  const question = "External assignment marker";
  const scope: ResearchAgentScope = {
    question,
    questions: [{ id: crypto.randomUUID(), key: "r1", question, maxAgeDays: 7 }],
    actorId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    operationId: "op",
    workspaceId: crypto.randomUUID(),
    noteId: null,
    personId: null,
    sourceUrls: ["https://example.org/document"],
    discoverSources: false,
    timeframe: { mode: "current" },
  };
  assert.ok(researchWorkflowInstructions(scope, old).includes(question));
  assert.equal(
    researchWorkflowAssignmentPrompt(scope, old),
    [
      "Investigate the authorized assignment and return a complete structured report candidate.",
      `Assignment: ${question}`,
      `Admitted questions: ${JSON.stringify(scope.questions)}`,
      `Timeframe: ${JSON.stringify(scope.timeframe)}`,
    ].join("\n"),
  );

  const system = researchWorkflowInstructions(scope, current);
  const priorEditor = pinResearchRunPolicy({
    ...current,
    investigatorPromptVersion: "fact-check-v1",
  });
  assert.match(researchWorkflowInstructions(scope, priorEditor), /absolute UTF-16 positions/);
  assert.match(system, /Copy the ref shown/);
  assert.doesNotMatch(system, /record_findings|absolute UTF-16 positions/);
  const assignment = researchWorkflowAssignmentPrompt(scope, current);
  assert.equal(
    system,
    researchWorkflowInstructions(
      { ...scope, question: "Different", questions: [], sourceUrls: [] },
      current,
    ),
  );
  assert.ok(!assignment.includes(scope.workspaceId));
  const data: unknown = JSON.parse(assignment.split("\n")[1]!);
  assert.deepEqual(data, {
    questions: scope.questions,
    timeframe: scope.timeframe,
    sourceUrls: scope.sourceUrls,
    discoverSources: false,
    limits: {
      maxModelSteps: current.maxModelSteps,
      maxSearchCalls: current.maxSearchCalls,
      maxToolCalls: current.maxToolCalls,
      maxSources: current.maxSources,
      maxEvidenceBytes: current.maxEvidenceBytes,
    },
  });
});

void test("legacy pinned work keeps its original execution owner", () => {
  assert.equal(execution.parse({}).executionVersion, "workflow-v1");
  assert.equal(
    execution.parse({ executionVersion: "research-agent-v2" }).executionVersion,
    "research-agent-v2",
  );
  assert.equal(execution.safeParse({ executionVersion: "unknown" }).success, false);
});

void test("agent limits reject unbounded execution and permit search-disabled work", () => {
  assert.equal(execution.parse({ maxSearchCalls: 0 }).maxSearchCalls, 0);

  for (const invalid of [
    { maxModelSteps: 0 },
    { maxModelSteps: 25 },
    { maxToolCalls: 49 },
    { maxSearchCalls: 9 },
    { maxSearchCalls: -1 },
  ]) {
    assert.equal(execution.safeParse(invalid).success, false);
  }
});

void test("new research pins a full-report output allowance while persisted limits remain exact", () => {
  const configured = readResearchPolicy({
    RESEARCH_ENABLED: "true",
    RESEARCH_MODEL: "@cf/fixture/research-workflow",
  });

  assert.ok(configured);
  const newlyPinned = pinResearchRunPolicy(configured, "research-workflow-v3");

  assert.equal(newlyPinned.maxOutputTokens, 8192);
  assert.ok(
    newlyPinned.maxInputTokens + newlyPinned.maxOutputTokens <= newlyPinned.contextWindowTokens,
  );
  assert.equal(
    researchRunPolicySchema.parse({ ...newlyPinned, maxOutputTokens: 2048 }).maxOutputTokens,
    2048,
  );
  assert.equal(
    researchRunPolicySchema.safeParse({ ...newlyPinned, maxOutputTokens: 8193 }).success,
    false,
  );
});
