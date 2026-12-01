import { createHash } from "node:crypto";

import {
  researchReferencedCandidateSchema,
  type ResearchWorkflowCandidate,
} from "../../../contracts/research/workflow";

export type CitationWindow = {
  ref: string;
  sourceId: string;
  url: string;
  retrievedAt: string;
  startOffset: number;
  text: string;
};

type IssuedPassage = { text: string; lengthsByRef: Record<string, number> };

export type IssuedReferences = Record<
  string,
  { url: string; retrievedAt: string; passages: Record<number, IssuedPassage> }
>;

export function researchRepairPassages(
  candidate: unknown,
  issued: IssuedReferences,
): { passages: Array<{ ref: string; text: string }>; missingRefs: string[] } {
  const parsed = researchReferencedCandidateSchema.safeParse(candidate);

  if (!parsed.success) {
    return { passages: [], missingRefs: [] };
  }

  const byRef = new Map<string, string>();

  for (const { passages } of Object.values(issued)) {
    for (const { text, lengthsByRef } of Object.values(passages)) {
      for (const [ref, length] of Object.entries(lengthsByRef)) {
        byRef.set(ref, text.slice(0, length));
      }
    }
  }

  const candidateRefs = new Set(
    parsed.data.findings.flatMap((finding) => finding.citations.map(({ ref }) => ref)),
  );

  const passages: Array<{ ref: string; text: string }> = [];

  const missingRefs: string[] = [];

  for (const ref of candidateRefs) {
    const text = byRef.get(ref);

    if (text === undefined) {
      missingRefs.push(ref);
    } else {
      passages.push({ ref, text });
    }
  }

  if (missingRefs.length) {
    for (const ref of [...byRef.keys()].sort()) {
      if (!candidateRefs.has(ref)) {
        passages.push({ ref, text: byRef.get(ref)! });
      }
    }
  }

  return { passages, missingRefs };
}

// Each retained page has fixed chunk starts, even when projected at a lower
// limit. Store its text at most once across steps, and one length per issued
// variant. Page bytes/reads and model steps are all bounded by the run pin.
export function retainIssuedReferences(
  previous: IssuedReferences,
  windows: CitationWindow[],
): IssuedReferences {
  const issued = structuredClone(previous);

  for (const window of windows) {
    const source = (issued[window.sourceId] ??= {
      url: window.url,
      retrievedAt: window.retrievedAt,
      passages: {},
    });

    const passage = (source.passages[window.startOffset] ??= { text: "", lengthsByRef: {} });

    if (window.text.length > passage.text.length) {
      passage.text = window.text;
    }

    passage.lengthsByRef[window.ref] = window.text.length;
  }

  return issued;
}

// Group short navigation lines; split longer blocks on paragraph or sentence
// boundaries. The minimum bounds metadata overhead even for newline-heavy pages.
const MIN_PASSAGE_LENGTH = 192;

const MAX_PASSAGE_LENGTH = 800;

function passageLength(text: string): number {
  const prefix = text.slice(MIN_PASSAGE_LENGTH, MAX_PASSAGE_LENGTH);

  const paragraph = /\r?\n\s*\r?\n/u.exec(prefix);

  if (paragraph) {
    return MIN_PASSAGE_LENGTH + paragraph.index + paragraph[0].length;
  }

  const sentence = /[.!?](?=\s)/u.exec(prefix);

  if (sentence) {
    return MIN_PASSAGE_LENGTH + sentence.index + 1;
  }

  if (text.length <= MAX_PASSAGE_LENGTH) {
    return text.length;
  }

  return /[\uD800-\uDBFF]/u.test(text[MAX_PASSAGE_LENGTH - 1]!)
    ? MAX_PASSAGE_LENGTH - 1
    : MAX_PASSAGE_LENGTH;
}

// Called only for successful results of the two authorized snapshot tools.
// The same immutable, visible window keeps its name across restore/correction.
export function citationWindows(
  runId: string,
  source: unknown,
  startOffset: number,
  text: string,
  visibleLength: number,
): CitationWindow[] {
  if (
    !source ||
    typeof source !== "object" ||
    !("sourceId" in source && typeof source.sourceId === "string") ||
    !("url" in source && typeof source.url === "string") ||
    !("retrievedAt" in source && typeof source.retrievedAt === "string") ||
    !Number.isSafeInteger(startOffset) ||
    startOffset < 0
  ) {
    throw new Error("Authorized research passage lacks snapshot provenance.");
  }

  const { sourceId, url, retrievedAt } = source;

  const windows: CitationWindow[] = [];

  let offset = 0;

  while (offset < visibleLength) {
    const length = Math.min(visibleLength - offset, passageLength(text.slice(offset)));

    const absoluteOffset = startOffset + offset;

    const ref = createHash("sha256")
      .update(JSON.stringify([runId, sourceId, absoluteOffset, length]))
      .digest("base64url")
      .slice(0, 16);

    windows.push({
      ref,
      sourceId,
      url,
      retrievedAt,
      startOffset: absoluteOffset,
      text: text.slice(offset, offset + length),
    });
    offset += length;
  }

  return windows;
}

export function resolveResearchReferences(
  raw: unknown,
  issued: IssuedReferences,
): { candidate: ResearchWorkflowCandidate } | { feedback: string } {
  const parsed = researchReferencedCandidateSchema.safeParse(raw);

  if (!parsed.success) {
    return {
      feedback: "Return a complete report; each citation takes only ref and exact excerpt.",
    };
  }

  const byRef = new Map<string, CitationWindow>();

  for (const [sourceId, { url, retrievedAt, passages }] of Object.entries(issued)) {
    for (const [start, { text, lengthsByRef }] of Object.entries(passages)) {
      for (const [ref, length] of Object.entries(lengthsByRef)) {
        byRef.set(ref, {
          ref,
          sourceId,
          url,
          retrievedAt,
          startOffset: Number(start),
          text: text.slice(0, length),
        });
      }
    }
  }

  const findings: ResearchWorkflowCandidate["findings"] = [];

  const invalid: string[] = [];

  for (const [findingIndex, finding] of parsed.data.findings.entries()) {
    const citations: ResearchWorkflowCandidate["findings"][number]["citations"] = [];

    for (const [index, { ref, excerpt }] of finding.citations.entries()) {
      const window = byRef.get(ref);

      const position = window?.text.indexOf(excerpt) ?? -1;

      if (!window || position < 0 || window.text.indexOf(excerpt, position + 1) !== -1) {
        invalid.push(`${findingIndex + 1}.${index + 1}`);
        continue;
      }

      const startOffset = window.startOffset + position;

      citations.push({
        sourceId: window.sourceId,
        url: window.url,
        retrievedAt: window.retrievedAt,
        startOffset,
        endOffset: startOffset + excerpt.length,
        excerpt,
      });
    }

    findings.push({ ...finding, citations });
  }

  if (invalid.length) {
    return {
      feedback: `Invalid finding.citation positions (1-based): ${invalid.join(", ")}. Select a shown ref and copy an excerpt occurring exactly once inside its text. Preserve valid siblings.`,
    };
  }

  return { candidate: { ...parsed.data, findings } };
}
