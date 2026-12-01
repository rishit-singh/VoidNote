import assert from "node:assert/strict";
import { test } from "node:test";

import { evidenceReadInputSchema } from "../../src/contracts/research/agent";
import { researchWorkflowReadInputSchema } from "../../src/contracts/research/workflow";
import { readResearchEvidencePassage } from "../../src/server/research/evidence-passages";

const sourceId = "10000000-0000-4000-8000-000000000001";

void test("literal seek finds relevant facts beyond navigation without changing exact UTF16 offsets", () => {
  const prefix = "İ Navigation 😀 ".repeat(2000);
  const fact = "Landing: Feb. 18, 2021. Objective: seek signs of ancient life.";
  const text = prefix + fact;
  const input = evidenceReadInputSchema.parse({
    sourceId,
    startOffset: 0,
    limit: 500,
    query: "landing",
  });
  const result = readResearchEvidencePassage(text, input);

  assert.ok(result);
  assert.equal(result.matchOffset, prefix.length);
  assert.ok(result.startOffset > 20_000);
  assert.ok(result.text.includes(fact));
  assert.equal(
    result.text,
    text.slice(result.startOffset, result.startOffset + result.text.length),
  );
  assert.ok(result.text.length <= 500);
});

void test("literal search does not interpret regex metacharacters and supports a next-match cursor", () => {
  const text = "LandingX Then Landing. One. Landing. Two.";
  const first = readResearchEvidencePassage(text, { startOffset: 0, limit: 12, query: "Landing." });

  assert.ok(first);
  assert.equal(first.matchOffset, text.indexOf("Landing."));
  const second = readResearchEvidencePassage(text, {
    startOffset: first.matchOffset + "Landing.".length,
    limit: 12,
    query: "Landing.",
  });

  assert.ok(second);
  assert.equal(second.matchOffset, text.lastIndexOf("Landing."));
  assert.equal(readResearchEvidencePassage(text, { startOffset: 0, limit: 40, query: ".*" }), null);
});

void test("offset reads retain their previous exact shape and bounded query inputs share one contract", () => {
  assert.deepEqual(readResearchEvidencePassage("0123456789", { startOffset: 3, limit: 4 }), {
    startOffset: 3,
    text: "3456",
    totalLength: 10,
  });
  const read = { sourceId, startOffset: 0, limit: 2000, query: "Objective" };

  assert.equal(researchWorkflowReadInputSchema.safeParse({ reads: [read] }).success, true);
  for (const invalid of [
    { ...read, limit: 6000 },
    { ...read, query: "" },
    { ...read, query: "x".repeat(201) },
    { ...read, limit: 1 },
  ]) {
    assert.equal(evidenceReadInputSchema.safeParse(invalid).success, false);
    assert.equal(researchWorkflowReadInputSchema.safeParse({ reads: [invalid] }).success, false);
  }
});
