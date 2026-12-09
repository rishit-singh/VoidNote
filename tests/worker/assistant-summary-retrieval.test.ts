import assert from "node:assert/strict";
import { test } from "node:test";

import {
  selectAssistantAnnotations,
  selectAssistantSummary,
  selectAssistantSummaryEvidence,
  selectedAssistantPage,
} from "../../src/ai/assistant-context";
import { summaryContextSchema } from "../../src/ai/context";
import { savedSummarySchema } from "../../src/contracts/analysis";
import { assistantArtifactListItemSchema } from "../../src/contracts/assistant";

const id = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const quote = "Only if the buyer retains the team.";
const passage = {
  evidenceId: id(5),
  segmentId: id(5),
  segmentRevision: 2,
  attributionRevision: 3,
  sourceUtteranceId: id(6),
  sequence: 0,
  orderKey: "",
  providerTrackId: "SPEAKER_01",
  assignment: { kind: "unassigned" },
  text: `The proposal is conditional. ${quote} We have not signed.`,
  startSeconds: 42,
  endSeconds: 49,
};
const source = { noteId: id(1), recordingId: id(2), runId: id(3), generation: 7 };
const statement = {
  text: "The sale is conditional on retaining the team.",
  citations: [{ evidenceId: id(5), quote }],
};
const saved = savedSummarySchema.parse({
  id: id(8),
  noteId: id(1),
  jobId: id(4),
  snapshotId: id(4),
  version: 2,
  source,
  analysis: {
    quickSummary: [{ text: "They discussed a sale.", citations: [{ evidenceId: id(5), quote }] }],
    detailedSummary: [],
    keywords: ["sale"],
    decisions: [],
    nextSteps: [],
    keyMoments: [{ title: "Sale conditions", significance: statement }],
    participants: [],
    engagement: { observations: [statement], limitations: ["Only recorded speech is available."] },
    agendaAssessment: [],
    memoryCandidates: [],
    overlapFindings: [],
    uncertainties: ["No agreement was signed."],
  },
  provenance: {
    model: "fixture",
    promptVersion: "summary-v14",
    schemaVersion: "summary-v1",
    policyVersion: "summary-v1",
  },
  createdAt: "2026-12-08T00:00:00Z",
});
const context = summaryContextSchema.parse({
  schemaVersion: 1,
  snapshotId: id(4),
  workspaceId: id(9),
  source,
  noteRevision: 2,
  title: "Sale discussion",
  passages: [passage],
  people: [],
  agenda: null,
  relatedConversations: [],
  coverage: { complete: true, passageCount: 1 },
});
const current = { summary: saved, freshness: "current" as const };
type Selection = Parameters<typeof selectAssistantSummary>[1];
const selection = (input: Partial<Selection> = {}): Selection => ({
  noteId: id(1),
  section: "summary",
  offset: 0,
  limit: 10,
  length: 12_000,
  ...input,
});
const quoteId = "keyMoments.0.significance.citations.0";
const evidenceInput = (input: Partial<Selection> = {}) =>
  selection({
    section: "summary-evidence",
    summaryJobId: id(4),
    quoteIds: [quoteId],
    ...input,
  });
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

void test("selected key moments expose sale conditions and stable quote IDs without unrelated sections", () => {
  const result = json(
    selectAssistantSummary(
      current,
      selection({
        summarySections: ["keyMoments", "keyMoments"],
      }),
      12_000,
    ),
  );
  assert.ok("selectedSections" in result);
  assert.equal(result.items.length, 1);
  assert.partialDeepStrictEqual(result.items[0]?.value, {
    significance: {
      text: statement.text,
      citations: [{ quoteId, evidenceId: id(5) }],
    },
  });
  assert.deepEqual(result.selectedSections, ["keyMoments"]);
  assert.ok(result.omittedSections.includes("quickSummary"));
  assert.equal(result.summaryJobId, saved.jobId);
  assert.equal(result.summary.snapshotId, saved.snapshotId);
  assert.equal(result.coverage, "complete-selection");
  assert.equal(result.sources[0]?.kind, "summary");
  assert.equal(result.sources[0]?.id, saved.jobId);
  assert.equal(JSON.stringify(result).includes("They discussed a sale."), false);
});

void test("nested engagement observations retain quote handles and explicit limitation items", () => {
  const result = json(
    selectAssistantSummary(current, selection({ summarySections: ["engagement"] }), 12_000),
  );
  assert.partialDeepStrictEqual(result.items[0]?.value, {
    citations: [{ quoteId: "engagement.observations.0.citations.0" }],
  });
  assert.equal(result.items[1]?.id, "engagement.limitations.0");
  assert.equal(result.items[1]?.value, "Only recorded speech is available.");
});

void test("quote ID lookup returns exact saved text and segment/audio lineage, not all snapshot text", () => {
  const result = json(
    selectAssistantSummaryEvidence(
      current,
      context,
      evidenceInput({
        quoteIds: [quoteId, quoteId],
      }),
      12_000,
    ),
  );
  assert.ok("currentTranscript" in result);
  assert.equal(result.items.length, 1);
  assert.partialDeepStrictEqual(result.items[0]?.value, {
    text: quote,
    segmentRevision: 2,
    attributionRevision: 3,
    sourceUtteranceId: id(6),
  });
  assert.equal(result.sources[0]?.id, passage.segmentId);
  assert.equal(result.sources[0]?.revision, source.generation);
  assert.equal(result.sources[0]?.startSeconds, 42);
  assert.equal(result.sources[0]?.endSeconds, 49);
  assert.equal(result.currentTranscript, false);
  assert.equal(JSON.stringify(result).includes("We have not signed."), false);
});

void test("selected evidence IDs return containing passages and deduplicate source dependencies", () => {
  const result = json(
    selectAssistantSummaryEvidence(
      current,
      context,
      evidenceInput({
        evidenceIds: [id(5), id(5)],
      }),
      12_000,
    ),
  );
  assert.equal(result.items.length, 2, "both requested quote and containing passage are returned");
  assert.partialDeepStrictEqual(result.items[1]?.value, { text: passage.text });
  assert.equal(result.sources.length, 1);
});

void test("unknown IDs disclose missing evidence without substituting an arbitrary passage", () => {
  const result = json(
    selectAssistantSummaryEvidence(
      current,
      context,
      evidenceInput({
        quoteIds: ["keyMoments.99.significance.citations.0"],
        evidenceIds: [id(99)],
      }),
      12_000,
    ),
  );
  assert.ok("missingIds" in result);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.sources, []);
  assert.deepEqual(result.missingIds, ["keyMoments.99.significance.citations.0", id(99)]);
});

void test("stale Summary and selected evidence return status only without content or write handles", () => {
  const stale = { ...current, freshness: "stale" as const };
  for (const result of [
    selectAssistantSummary(stale, selection({ summarySections: ["keyMoments"] }), 12_000),
    selectAssistantSummaryEvidence(stale, context, evidenceInput(), 12_000),
  ]) {
    const output = json(result);
    assert.ok("guidance" in output);
    assert.equal(output.freshness, "stale");
    assert.equal(output.unavailable, "stale_summary");
    assert.equal(output.coverage, "unavailable");
    assert.match(output.guidance, /current filtered transcript_read/);
    assert.deepEqual(output.summary, { jobId: saved.jobId, version: saved.version });
    assert.deepEqual(output.items, []);
    assert.deepEqual(output.sources, []);
    assert.equal(JSON.stringify(output).includes(quote), false);
    assert.equal(JSON.stringify(output).includes(statement.text), false);
    assert.equal(JSON.stringify(output).includes(passage.text), false);
    assert.equal(JSON.stringify(output).includes("They discussed a sale."), false);
    assert.equal("sourceReferences" in output, false);
    assert.equal("source" in output.summary, false);
  }
  const unavailable = selectAssistantSummary(null, selection(), 12_000);
  assert.equal(unavailable.freshness, "unavailable");
  assert.equal(unavailable.nextOffset, null);
  assert.deepEqual(unavailable.sources, []);
});

void test("mismatched note, snapshot and non-exact saved quotes are rejected", () => {
  assert.throws(
    () =>
      selectAssistantSummaryEvidence(
        current,
        context,
        evidenceInput({
          noteId: id(99),
        }),
        12_000,
      ),
    /does not belong/,
  );
  assert.throws(
    () =>
      selectAssistantSummaryEvidence(
        current,
        {
          ...context,
          snapshotId: id(99),
        },
        evidenceInput(),
        12_000,
      ),
    /does not belong/,
  );
  assert.throws(
    () =>
      selectAssistantSummaryEvidence(
        current,
        {
          ...context,
          passages: [{ ...context.passages[0]!, text: "Changed words" }],
        },
        evidenceInput(),
        12_000,
      ),
    /does not match/,
  );
});

void test("UTF-8 budgets omit whole oversized items and advance without repeating selected evidence", () => {
  const items = [
    { id: "oversized", value: "🙂".repeat(5000) },
    ...Array.from({ length: 6 }, (_, index) => ({ id: `item-${index}`, value: "界".repeat(80) })),
  ];
  const seen: string[] = [];
  let offset = 0;
  do {
    const result = selectedAssistantPage(items, { offset, limit: 3 }, 900, { section: "fixture" });
    assert.ok(new TextEncoder().encode(JSON.stringify(result)).byteLength <= 900);
    seen.push(...result.items.map((item) => item.id), ...result.omittedItemIds);
    if (offset === 0) {
      assert.deepEqual(result.omittedItemIds, ["oversized"]);
      assert.equal(result.coverage, "omitted-oversized");
    }
    if (result.nextOffset === null) {
      break;
    }
    assert.ok(result.nextOffset > offset);
    offset = result.nextOffset;
  } while (offset < items.length);
  assert.equal(new Set(seen).size, items.length);
  assert.equal(seen.length, items.length);
});

void test("annotation discovery retains only selected artifact revision dependencies within its byte budget", () => {
  const artifacts = Array.from({ length: 100 }, (_, index) =>
    assistantArtifactListItemSchema.parse({
      id: id(100 + index),
      kind: index === 0 ? "file" : "annotation",
      noteId: id(1),
      name: `Annotation ${index}`,
      revision: index + 1,
      mediaType: "text/markdown",
      createdAt: "2026-12-08T00:00:00Z",
      sources: [],
    }),
  );
  const page = selectAssistantAnnotations(artifacts, { offset: 1, limit: 2 }, 4000);
  assert.deepEqual(
    page.items.map((item) => item.id),
    [id(102), id(103)],
  );
  assert.deepEqual(page.sources, [
    { kind: "artifact", id: id(102), revision: 3, label: "Annotation 2" },
    { kind: "artifact", id: id(103), revision: 4, label: "Annotation 3" },
  ]);
  assert.equal(page.contentRead, false);
  assert.equal(page.candidateLimitReached, true);
  assert.equal(page.nextOffset, 3);
  assert.equal(page.totalItems, 99);

  const bounded = selectAssistantAnnotations(
    [{ ...artifacts[1]!, name: "界".repeat(300) }, artifacts[2]!],
    { offset: 0, limit: 2 },
    1000,
  );
  assert.deepEqual(bounded.omittedItemIds, [id(101)]);
  assert.deepEqual(
    bounded.items.map((item) => item.id),
    [id(102)],
  );
  assert.deepEqual(bounded.sources, [
    { kind: "artifact", id: id(102), revision: 3, label: "Annotation 2" },
  ]);
  assert.ok(new TextEncoder().encode(JSON.stringify(bounded)).byteLength <= 1000);
});
