import assert from "node:assert/strict";
import { test } from "node:test";

import { assistantMemorySchema, assistantSourceSchema } from "../../src/contracts/assistant";
import { deterministicId, fingerprint } from "../../src/db/assistant/shared";
import { publishedFindingExpiry } from "../../src/db/assistant/research-sources";
import type { ResearchRunFinding } from "../../src/contracts/research/runs";

const runId = "11111111-1111-4111-8111-111111111111";
const findingId = "22222222-2222-4222-8222-222222222222";

void test("memory serialization retains the exact research publication and finding proof", () => {
  const source = {
    kind: "research-finding" as const,
    id: findingId,
    label: "Published finding",
    researchRunId: runId,
    researchReportVersion: "research-report-v1" as const,
    researchReportDigest: "a".repeat(64),
    researchFindingDigest: "b".repeat(64),
  };
  const memory = assistantMemorySchema.parse({
    id: findingId,
    subjectId: runId,
    kind: "claim",
    content: "A sourced claim.",
    provenance: "source-supported",
    sources: [source],
    status: "active",
    revision: 1,
    expiresAt: null,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
  });
  assert.deepEqual(memory.sources, [source]);
  assert.equal(
    assistantSourceSchema.safeParse({ ...source, researchFindingDigest: "changed" }).success,
    false,
  );
  assert.equal(
    assistantSourceSchema.safeParse({ ...source, researchReportVersion: "unknown" }).success,
    false,
  );
});

void test("legacy sources remain unchanged and report sources preserve publication identity", () => {
  const legacy = { kind: "memory", id: findingId, label: "Claim", revision: 2 };
  assert.deepEqual(assistantSourceSchema.parse(legacy), legacy);
  const report = {
    kind: "research-report",
    id: runId,
    label: "Published report",
    researchRunId: runId,
    researchReportVersion: "research-report-v1",
    researchReportDigest: "a".repeat(64),
  };
  assert.deepEqual(assistantSourceSchema.parse(report), report);
});

void test("publication identities survive JSON key ordering but distinguish changed evidence", () => {
  const first = fingerprint({ answer: "A", findings: [{ id: findingId, statement: "Claim" }] });
  const replay = fingerprint({ findings: [{ statement: "Claim", id: findingId }], answer: "A" });
  const changed = fingerprint({
    answer: "A",
    findings: [{ id: findingId, statement: "Correction" }],
  });
  assert.equal(first, replay);
  const operation = (digest: string) =>
    deterministicId(runId, runId, `research-memory-v1:${digest}:${findingId}`);
  assert.equal(operation(first), operation(replay));
  assert.notEqual(operation(first), operation(changed));
});

void test("per-fact expiry pins the oldest citation date and survives delayed replay", () => {
  const finding: ResearchRunFinding = {
    id: findingId,
    questionId: runId,
    question: "What is their current role?",
    statement: "Engineer",
    outcome: "supported",
    classification: "direct-evidence",
    explanation: "Direct evidence",
    citations: ["2020-01-01T00:00:00.000Z", "2020-01-10T00:00:00.000Z"].map((retrievedAt) => ({
      sourceId: findingId,
      url: "https://example.org/profile",
      excerpt: "Engineer",
      startOffset: 0,
      endOffset: 8,
      retrievedAt,
    })),
  };
  const payload = {
    factQuestions: [
      {
        questionId: runId,
        key: "current_role",
        question: finding.question,
        maxAgeDays: 30,
      },
    ],
  };
  assert.equal(publishedFindingExpiry(payload, finding), "2020-01-31T00:00:00.000Z");
  assert.equal(
    publishedFindingExpiry(payload, { ...finding, citations: [...finding.citations].reverse() }),
    "2020-01-31T00:00:00.000Z",
  );
  assert.equal(publishedFindingExpiry({}, finding), null);
  assert.throws(() => publishedFindingExpiry(payload, { ...finding, questionId: findingId }));
  assert.throws(() => publishedFindingExpiry(payload, { ...finding, citations: [] }));
});
