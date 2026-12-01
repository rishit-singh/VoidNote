import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { readResearchRunPolicy } from "../../src/config/research-runs";
import { requestResearchRunSchema } from "../../src/contracts/research/runs";

const profile = () => ({
  workspaceId: randomUUID(),
  commandId: randomUUID(),
  personId: randomUUID(),
  question: "Check these professional facts.",
  expectedProfileRevision: 3,
  expectedContactRevision: 2,
  sourceUrls: ["https://example.org/person"],
  factRequests: Array.from({ length: 8 }, (_, index) => ({
    key: `fact_${index}`,
    question: `What supports claim ${index}?`,
    maxAgeDays: index + 1,
  })),
});

void test("eight profile facts preserve stable keys and independent freshness", () => {
  const input = profile();
  const parsed = requestResearchRunSchema.parse(input);
  assert.deepEqual(parsed.factRequests, input.factRequests);
  assert.deepEqual(parsed.subquestions, []);
  assert.equal(
    requestResearchRunSchema.safeParse({
      ...input,
      factRequests: [...input.factRequests, { key: "extra", question: "Extra question?" }],
    }).success,
    false,
  );
  assert.equal(
    requestResearchRunSchema.safeParse({
      ...input,
      factRequests: [input.factRequests[0], input.factRequests[0]],
    }).success,
    false,
  );
  assert.equal(requestResearchRunSchema.safeParse({ ...input, personId: null }).success, false);
  assert.equal(
    requestResearchRunSchema.safeParse({ ...input, subquestions: ["An extra question?"] }).success,
    false,
  );
});

void test("summary origin is retained in the validated immutable request", () => {
  const summaryOrigin = { summaryId: randomUUID(), snapshotId: randomUUID(), targetKeys: ["role"] };
  assert.deepEqual(
    requestResearchRunSchema.parse({ ...profile(), summaryOrigin }).summaryOrigin,
    summaryOrigin,
  );
});

void test("V3 availability uses investigation and agent bindings rather than legacy workflow", () => {
  const env = {
    RESEARCH_ENABLED: "true",
    RESEARCH_AGENT_ENABLED: "true",
    RESEARCH_MODEL: "fixture",
    AI: {},
    HYPERDRIVE: {},
    RESEARCH_INVESTIGATION_WORKFLOW: {},
    RESEARCH_WORKFLOW_AGENT: {},
  };
  assert.equal(readResearchRunPolicy(env, true)?.executionVersion, "research-workflow-v3");
  assert.equal(
    readResearchRunPolicy(
      { ...env, RESEARCH_INVESTIGATION_WORKFLOW: undefined, RESEARCH_RUN_WORKFLOW: {} },
      true,
    ),
    null,
  );
  assert.equal(
    readResearchRunPolicy(
      { ...env, RESEARCH_AGENT_ENABLED: "false", RESEARCH_RUN_WORKFLOW: {} },
      true,
    ),
    null,
  );
  assert.equal(
    readResearchRunPolicy({ ...env, RESEARCH_AGENT_ENABLED: "false", RESEARCH_RUN_WORKFLOW: {} })
      ?.maxQuestions,
    4,
  );
});
