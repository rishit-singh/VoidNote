import assert from "node:assert/strict";
import { it } from "node:test";

import { resolveRunCitations, validateRunCitations } from "../../src/ai/research/runs/validation";

const source = {
  sourceId: "source",
  url: "https://example.org",
  retrievedAt: "2026-11-29T00:00:00.000Z",
  text: "🚀 heading: Mars 🪨 evidence.",
};
const citation = {
  sourceId: source.sourceId,
  url: source.url,
  retrievedAt: source.retrievedAt,
  excerpt: "Mars 🪨",
  startOffset: 1,
  endOffset: 2,
};

void it("resolves unique literal excerpts with UTF-16 offsets without mutating input", () => {
  const result = resolveRunCitations([citation], [source]);

  assert.equal(result.valid, true);
  if (!result.valid) {
    return;
  }

  assert.deepEqual(result.citations, [{ ...citation, startOffset: 12, endOffset: 19 }]);
  assert.deepEqual(validateRunCitations(result.citations, [source]), { valid: true });
  assert.equal(citation.startOffset, 1);
});

void it("rejects missing, normalized-only, and overlapping ambiguous excerpts", () => {
  for (const [text, excerpt, reason] of [
    ["Mars", "Venus", "excerpt-not-found"],
    ["Mars  rock", "Mars rock", "excerpt-not-found"],
    ["café", "cafe\u0301", "excerpt-not-found"],
    ["aaaa", "aaa", "ambiguous-excerpt-offset"],
  ] as const) {
    const result = resolveRunCitations([{ ...citation, excerpt }], [{ ...source, text }]);

    assert.equal(result.valid, false);
    if (!result.valid) {
      assert.equal(result.reason, reason);
    }
  }
});

void it("preserves an exact valid occurrence even when the excerpt repeats", () => {
  const repeated = { ...source, text: "Mars Mars" };
  const exact = { ...citation, excerpt: "Mars", startOffset: 5, endOffset: 9 };

  assert.deepEqual(resolveRunCitations([exact], [repeated]), {
    valid: true,
    citations: [exact],
  });
});

void it("never repairs incorrect source identity, URL, or timestamp", () => {
  for (const changed of [
    { sourceId: "other" },
    { url: "https://example.net" },
    { retrievedAt: "2026-11-28T00:00:00.000Z" },
  ]) {
    assert.deepEqual(resolveRunCitations([{ ...citation, ...changed }], [source]), {
      valid: false,
      reason: "unknown-or-mismatched-source",
      citationIndex: 0,
    });
  }
});
