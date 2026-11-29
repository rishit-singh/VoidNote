import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

import { readResearchPolicy } from "../../src/config/research";
import { pinResearchRunPolicy, researchRunPolicySchema } from "../../src/config/research-runs";

const execution = z.object({
  executionVersion: researchRunPolicySchema.shape.executionVersion,
  maxModelSteps: researchRunPolicySchema.shape.maxModelSteps,
  maxSearchCalls: researchRunPolicySchema.shape.maxSearchCalls,
  maxToolCalls: researchRunPolicySchema.shape.maxToolCalls,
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
