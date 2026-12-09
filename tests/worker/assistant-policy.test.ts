import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AssistantConfigurationError,
  assistantPolicySchema,
  readAssistantPolicy,
} from "../../src/config/assistant.ts";

const enabled = { ASSISTANT_ENABLED: "true", ASSISTANT_MODEL: "fixture" };

void test("new Ask policies use configurable headroom without changing historical omissions", () => {
  const policy = readAssistantPolicy(enabled)!;
  assert.equal(policy.skillVersion, "assistant-skills-v9");
  assert.equal(policy.maxSteps, 24);
  assert.equal(policy.maxToolCalls, 32);
  assert.equal(policy.maxContextBytes, 144_000);
  assert.equal(policy.maxToolResultBytes, 24_000);
  assert.equal(policy.maxOutputTokens, 4096);
  assert.equal(policy.timeoutMs, 180_000);

  const historical = assistantPolicySchema.parse({
    version: "assistant-v1",
    skillVersion: "assistant-skills-v8",
    model: "fixture",
  });
  assert.equal(historical.maxSteps, 4);
  assert.equal(historical.maxToolCalls, 10);
  assert.equal(historical.maxOutputTokens, 2048);
  assert.equal(historical.maxContextBytes, 96_000);
  assert.equal(historical.timeoutMs, 90_000);
});

void test("environment overrides resolve once; saved policy is independent of later configuration", () => {
  const admitted = readAssistantPolicy({
    ...enabled,
    ASSISTANT_MAX_STEPS: " 20 ",
    ASSISTANT_MAX_TOOL_CALLS: "28",
    ASSISTANT_MAX_CONTEXT_BYTES: "128000",
    ASSISTANT_MAX_TOOL_RESULT_BYTES: "16000",
    ASSISTANT_MAX_OUTPUT_TOKENS: "3072",
    ASSISTANT_TIMEOUT_MS: "120000",
    ASSISTANT_MAX_HISTORY_MESSAGES: "18",
    ASSISTANT_REASONING_EFFORT: "low",
  })!;
  const stored = JSON.stringify(admitted);
  const later = readAssistantPolicy({ ...enabled, ASSISTANT_MAX_STEPS: "16" })!;
  assert.equal(later.maxSteps, 16);
  assert.deepEqual(assistantPolicySchema.parse(JSON.parse(stored)), admitted);
  assert.equal(admitted.maxSteps, 20);
  assert.equal(admitted.maxToolCalls, 28);
  assert.equal(admitted.maxContextBytes, 128_000);
  assert.equal(admitted.maxToolResultBytes, 16_000);
  assert.equal(admitted.maxOutputTokens, 3072);
  assert.equal(admitted.timeoutMs, 120_000);
  assert.equal(admitted.maxHistoryMessages, 18);
  assert.equal(admitted.reasoningEffort, "low");
});

void test("enabled invalid configuration names the setting without leaking its value", () => {
  for (const value of ["", " ", "NaN", "Infinity", "1.5", "-1", "1", "49", "24junk", "2e1"]) {
    assert.throws(
      () => readAssistantPolicy({ ...enabled, ASSISTANT_MAX_STEPS: value }),
      (error: unknown) =>
        error instanceof AssistantConfigurationError &&
        error.message === "Invalid Assistant configuration: ASSISTANT_MAX_STEPS.",
    );
  }
  assert.throws(() => readAssistantPolicy({ ...enabled, ASSISTANT_MODEL: "" }), /ASSISTANT_MODEL/);
  assert.throws(
    () =>
      readAssistantPolicy({
        ...enabled,
        ASSISTANT_MAX_CONTEXT_BYTES: "16000",
        ASSISTANT_MAX_TOOL_RESULT_BYTES: "16000",
      }),
    /ASSISTANT_MAX_TOOL_RESULT_BYTES/,
  );
  assert.throws(
    () => readAssistantPolicy({ ...enabled, ASSISTANT_MAX_TOOL_CALLS: "65" }),
    /ASSISTANT_MAX_TOOL_CALLS/,
  );
  assert.throws(
    () => readAssistantPolicy({ ...enabled, ASSISTANT_TIMEOUT_MS: "180001" }),
    /ASSISTANT_TIMEOUT_MS/,
  );
  assert.equal(
    readAssistantPolicy({ ASSISTANT_ENABLED: "false", ASSISTANT_MAX_STEPS: "bad" }),
    null,
  );
});
