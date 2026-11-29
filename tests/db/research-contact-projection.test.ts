import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { researchRunDetailSchema } from "../../src/contracts/research/runs";
import { projectContactResearchRun } from "../../src/db/research/contact-history";

void test("secondary profile receives only its keyed claims, without whole-run prose or unrelated gaps", () => {
  const facts = [
    {
      key: "alice_only",
      question: "Alice's professional role?",
      questionId: randomUUID(),
      maxAgeDays: 7,
    },
    {
      key: "alice_bob",
      question: "Did Alice and Bob coauthor the paper?",
      questionId: randomUUID(),
      maxAgeDays: 30,
    },
  ];
  const findings = facts.map((fact) => ({
    id: randomUUID(),
    questionId: fact.questionId,
    question: fact.question,
    outcome: "supported",
    statement: `Evidence for ${fact.key}`,
    classification: "direct-evidence",
    explanation: "Source quotation supports this claim.",
    citations: [],
  }));
  const run = researchRunDetailSchema.parse({
    id: randomUUID(),
    workspaceId: randomUUID(),
    personId: randomUUID(),
    noteId: randomUUID(),
    question: "Alice's claims",
    factRequests: facts,
    status: "completed",
    stage: "finished",
    summaryOrigin: {
      summaryId: randomUUID(),
      snapshotId: randomUUID(),
      targetKeys: facts.map((fact) => fact.key),
    },
    findings,
    quality: "answered",
    gaps: ["Alice-only gap"],
    error: null,
    report: {
      version: "research-report-v1",
      answer: "Alice-only prose and shared prose.",
      quality: "answered",
      findings,
      gaps: ["Alice-only gap"],
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const original = structuredClone(run);
  const bob = projectContactResearchRun(run, new Set(["alice_bob"]));
  assert.deepEqual(bob.factRequests, [facts[1]]);
  assert.deepEqual(bob.findings, [run.findings[1]]);
  assert.deepEqual(bob.report?.findings, [run.findings[1]]);
  assert.equal(bob.report?.answer, "");
  assert.deepEqual(bob.gaps, []);
  assert.deepEqual(bob.report?.gaps, []);
  assert.equal(bob.id, run.id);
  assert.deepEqual(run, original);
  assert.equal(projectContactResearchRun(run, new Set()).findings.length, 0);
  assert.equal(projectContactResearchRun(run, new Set(["unrelated"])).findings.length, 0);
  const alice = projectContactResearchRun(run, new Set(["alice_only", "alice_bob"]));
  assert.equal(alice.findings.length, 2);
});
