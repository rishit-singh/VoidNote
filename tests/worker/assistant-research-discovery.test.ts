import assert from "node:assert/strict";
import { test } from "node:test";

import { contactResearchFacts } from "../../src/ai/assistant-research-facts";
import { contactResearchHistoryEntrySchema } from "../../src/contracts/research/contact-history";

const id = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const timestamp = "2026-12-08T00:00:00Z";
const question = "Where does Ada work?";
const citation = {
  sourceId: id(6),
  url: "https://example.com/ada",
  excerpt: "Ada works at Example.",
  retrievedAt: timestamp,
};
const history = [
  contactResearchHistoryEntrySchema.parse({
    kind: "run",
    run: {
      id: id(1),
      workspaceId: id(2),
      noteId: null,
      personId: id(3),
      personRevision: 4,
      contactRevision: 2,
      factRequests: [{ questionId: id(4), key: "employer", question, maxAgeDays: 30 }],
      question,
      status: "completed",
      stage: "finished",
      report: null,
      quality: "answered",
      findings: [
        {
          id: id(5),
          questionId: id(4),
          question,
          outcome: "supported",
          statement: "Ada works at Example.",
          classification: "direct-evidence",
          explanation: "The profile names the employer.",
          citations: [{ ...citation, startOffset: 0, endOffset: 21 }],
        },
      ],
      gaps: [],
      error: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  }),
  contactResearchHistoryEntrySchema.parse({
    kind: "batch",
    batchId: id(7),
    createdAt: timestamp,
    canCancel: false,
    item: {
      personId: id(3),
      profileRevision: 3,
      contactRevision: 1,
      displayName: "Ada",
      generation: 1,
      status: "completed",
      requestedFacts: [{ key: "employer", question, maxAgeDays: 30 }],
      sourceUrls: [],
      findings: [
        {
          key: "employer",
          question,
          status: "supported",
          answer: "Ada previously worked elsewhere.",
          explanation: "An older profile.",
          citations: [{ ...citation, asOf: null }],
        },
      ],
      error: null,
      retryable: false,
      updatedAt: timestamp,
    },
  }),
];
const revisions = { personId: id(3), person: 4, contact: 2 };

void test("v9 contact research discovery retains selection metadata without exposing finding claims", () => {
  const result = contactResearchFacts(history, revisions, true);
  assert.deepEqual(result.items, [
    { backend: "run", researchId: id(1), findingId: id(5), key: "employer", question },
    { backend: "batch", researchId: id(7), findingId: "employer", key: "employer", question },
  ]);
  assert.equal(result.truncated, false);
  assert.match(result.evidence, /research_get/);
  const serialized = JSON.stringify(result.items);
  for (const forbidden of [
    "statement",
    "citations",
    "classification",
    "outcome",
    "identityCurrent",
    "Ada works at Example.",
    "Ada previously worked elsewhere.",
    citation.url,
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
});

void test("historical contact research projection preserves findings, citations and freshness by default", () => {
  const result = contactResearchFacts(history, revisions);
  assert.deepEqual(result, contactResearchFacts(history, revisions, false));
  assert.deepEqual(result.items, [
    {
      backend: "run",
      researchId: id(1),
      findingId: id(5),
      key: "employer",
      maxAgeDays: 30,
      question,
      outcome: "supported",
      statement: "Ada works at Example.",
      statementTruncated: false,
      classification: "direct-evidence",
      identityCurrent: true,
      citations: [{ sourceId: citation.sourceId, url: citation.url, retrievedAt: timestamp }],
    },
    {
      backend: "batch",
      researchId: id(7),
      findingId: "employer",
      key: "employer",
      maxAgeDays: 30,
      question,
      outcome: "supported",
      statement: "Ada previously worked elsewhere.",
      statementTruncated: false,
      classification: null,
      identityCurrent: false,
      citations: [{ sourceId: citation.sourceId, url: citation.url, retrievedAt: timestamp }],
    },
  ]);
});

void test("metadata-only discovery retains the historical eight-item bound and omission signal", () => {
  const result = contactResearchFacts(
    Array.from({ length: 5 }, () => history).flat(),
    revisions,
    true,
  );
  assert.equal(result.items.length, 8);
  assert.equal(result.truncated, true);
});
