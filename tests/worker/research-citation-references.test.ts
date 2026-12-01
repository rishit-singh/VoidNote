import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type CitationWindow,
  type IssuedReferences,
  researchRepairPassages,
  resolveResearchReferences,
  retainIssuedReferences,
} from "../../src/ai/research/agent/citation-references";
import {
  boundResearchModelContext,
  researchModelInputBound,
} from "../../src/ai/research/agent/context";

type ModelParams = Parameters<typeof boundResearchModelContext>[0];
const policy = { maxInputTokens: 64_000, maxOutputTokens: 8000, contextWindowTokens: 128_000 };
const source = {
  sourceId: "10000000-0000-4000-8000-000000000001",
  url: "https://www.nasa.gov/news-release/liftoff-nasas-artemis-i-mega-rocket-launches-orion-to-moon/",
  retrievedAt: "2026-11-29T00:00:00Z",
};
const caption =
  "NASA’s Space Launch System rocket carrying the Orion spacecraft launches on the Artemis I flight test, Wednesday, Nov. 16, 2022, from Launch Complex 39B at NASA’s Kennedy Space Center in Florida.";

function request(text: string, toolName = "evidence_read"): ModelParams {
  return {
    prompt: [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "read",
            toolName,
            output: { type: "json", value: [{ ok: true, source, startOffset: 23763, text }] },
          },
        ],
      },
    ],
    tools: [
      { type: "function", name: toolName, inputSchema: { type: "object" } },
      { type: "function", name: "think_final_answer", inputSchema: { type: "object" } },
    ],
  };
}

function project(
  original: ModelParams,
  runId = "run-a",
  limit = policy.maxInputTokens,
  finish = false,
) {
  const references = { runId, windows: [] as CitationWindow[] };
  const bounded = boundResearchModelContext(
    original,
    { ...policy, maxInputTokens: limit },
    finish,
    references,
  );
  const message = bounded.prompt[0];
  assert.ok(message?.role === "tool");
  const part = message.content[0];
  assert.ok(part?.type === "tool-result" && part.output.type === "json");
  const [page] = part.output.value as Array<{
    passages?: Array<{ ref: string; text: string }>;
    text?: string;
  }>;
  return {
    bounded,
    windows: references.windows,
    issued: retainIssuedReferences({}, references.windows),
    page: page!,
  };
}

function candidate(ref: string, excerpt: string) {
  return {
    answer: "Orion launched.",
    quality: "answered",
    gaps: [],
    stopReason: "evidence-sufficient",
    findings: [
      {
        questionId: "10000000-0000-4000-8000-000000000002",
        outcome: "supported",
        statement: "Orion launched.",
        classification: "direct-evidence",
        explanation: "Launch record.",
        citations: [{ ref, excerpt }],
      },
    ],
  };
}

void test("NASA caption and adjacent body occurrence can each be selected with the identical 195-character quote", () => {
  const text = `[![${caption}](https://www.nasa.gov/wp-content/uploads/2022/11/nhq202211160203.jpg?w=2048)](https://www.nasa.gov/wp-content/uploads/2022/11/nhq202211160203.jpg)\n\n${caption} NASA’s Artemis I mission is the first integrated flight test of the agency’s deep space exploration systems.`;
  const original = request(text, "retrieve_sources");
  const { page, windows } = project(original);
  assert.equal(caption.length, 195);
  assert.equal(page.text, undefined);
  assert.deepEqual(
    page.passages,
    windows.map(({ ref, text }) => ({ ref, text })),
  );
  assert.equal(page.passages.map(({ text }) => text).join(""), text);
  const occurrences = windows.filter((window) => window.text.includes(caption));
  assert.equal(occurrences.length, 2);
  assert.notEqual(occurrences[0]!.ref, occurrences[1]!.ref);
  const restored = JSON.parse(
    JSON.stringify(retainIssuedReferences({}, windows)),
  ) as IssuedReferences;
  const correction = project(original, "run-a", policy.maxInputTokens, true);
  assert.deepEqual(correction.issued, restored);
  for (const [index, window] of occurrences.entries()) {
    const resolved = resolveResearchReferences(candidate(window.ref, caption), restored);
    assert.ok("candidate" in resolved);
    const startOffset = 23763 + (index === 0 ? text.indexOf(caption) : text.lastIndexOf(caption));
    assert.deepEqual(resolved.candidate.findings[0]!.citations, [
      { ...source, excerpt: caption, startOffset, endOffset: startOffset + caption.length },
    ]);
  }
});

void test("admission counts ref overhead and tool metadata; only visible clipped windows resolve", () => {
  const original = request("📚".repeat(1900) + "Clipped ending.");
  const full = project(original);
  const limit = researchModelInputBound(full.bounded) - 2000;
  const { bounded, windows, page, issued } = project(original, "run-a", limit);
  assert.ok(researchModelInputBound(bounded) <= limit);
  assert.deepEqual(bounded.toolChoice, { type: "tool", toolName: "think_final_answer" });
  assert.ok(windows.length > 0);
  assert.deepEqual(
    page.passages,
    windows.map(({ ref, text }) => ({ ref, text })),
  );
  assert.ok(!JSON.stringify(bounded).includes("Clipped ending."));
  assert.ok(windows.every(({ text }) => text.endsWith("📚")));
  assert.ok(
    "feedback" in
      resolveResearchReferences(candidate(full.windows.at(-1)!.ref, "Clipped ending."), issued),
  );
  assert.ok(
    "feedback" in
      resolveResearchReferences(candidate(windows.at(-1)!.ref, "Clipped ending."), issued),
  );
  const retained = retainIssuedReferences(full.issued, windows);
  const restored = JSON.parse(JSON.stringify(retained)) as IssuedReferences;
  const clipped = windows.at(-1)!;
  const longer = full.windows.find(({ startOffset }) => startOffset === clipped.startOffset)!;
  assert.ok(longer.text.length > clipped.text.length);
  assert.ok("feedback" in resolveResearchReferences(candidate(clipped.ref, longer.text), restored));
  assert.ok("candidate" in resolveResearchReferences(candidate(longer.ref, longer.text), restored));
  assert.ok(
    "candidate" in
      resolveResearchReferences(candidate(full.windows.at(-1)!.ref, "Clipped ending."), restored),
  );
  assert.deepEqual(retainIssuedReferences(restored, windows), restored);
  assert.deepEqual(
    Object.values(restored[source.sourceId]!.passages).map((p) => p.text),
    full.windows.map((w) => w.text),
  );
});

void test("overlapping duplicates, unissued refs, non-evidence tools and caller metadata cannot authorize citations", () => {
  const original = request("aaaa 📚");
  const { windows, issued } = project(original);
  const ref = windows[0]!.ref;
  assert.ok("feedback" in resolveResearchReferences(candidate(ref, "aaa"), issued));
  assert.ok(
    "feedback" in
      resolveResearchReferences(candidate(ref, "📚"), project(original, "another-run").issued),
  );
  assert.ok("feedback" in resolveResearchReferences(candidate("unissued", "📚"), issued));
  const forged = candidate(ref, "📚");
  Object.assign(forged.findings[0]!.citations[0]!, { startOffset: 0 });
  assert.ok("feedback" in resolveResearchReferences(forged, issued));
  assert.deepEqual(project(request("aaaa 📚", "search_sources")).windows, []);
  const resolved = resolveResearchReferences(candidate(ref, "📚"), issued);
  assert.ok("candidate" in resolved);
  assert.equal(resolved.candidate.findings[0]!.citations[0]!.endOffset, 23770);
  const invalid = candidate(ref, "aaa");
  invalid.findings[0]!.citations.push({ ref, excerpt: "📚" }, { ref: "unissued", excerpt: "a" });
  invalid.findings.push(candidate(ref, "omitted").findings[0]!);
  const feedback = resolveResearchReferences(invalid, issued);
  assert.ok("feedback" in feedback && feedback.feedback.includes("1.1, 1.3, 2.1"));
});

void test("unknown citation repair keeps valid refs first and supplies deterministic issued alternatives", () => {
  const alternative = "Previously shown alternative passage.";
  const original = request(`${"📚".repeat(1900)}${alternative}`);
  const full = project(original);
  const limit = researchModelInputBound(full.bounded) - 2000;
  const clipped = project(original, "run-a", limit);
  const knownRef = full.windows[0]!.ref;
  const repairCandidate = candidate("unissued-ref", "replacement excerpt");
  repairCandidate.findings[0]!.citations.unshift({
    ref: knownRef,
    excerpt: "valid excerpt",
  });

  assert.ok(!JSON.stringify(clipped.bounded).includes(alternative));
  const repair = researchRepairPassages(repairCandidate, full.issued);
  assert.deepEqual(repair.missingRefs, ["unissued-ref"]);
  assert.equal(repair.passages[0]?.ref, knownRef);
  assert.ok(
    repair.passages.some(({ text }) => text.includes(alternative)),
    "Repair receives an already-issued alternative even when the prior tool text is clipped.",
  );
  assert.deepEqual(
    repair.passages.slice(1).map(({ ref }) => ref),
    repair.passages
      .slice(1)
      .map(({ ref }) => ref)
      .toSorted(),
    "Alternative refs are deterministic after candidate refs.",
  );
  assert.equal(new Set(repair.passages.map(({ ref }) => ref)).size, repair.passages.length);
});
