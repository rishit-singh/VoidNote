import type { EvidenceReadInput } from "../../contracts/research/agent";

const MAX_LEADING_CONTEXT_CHARACTERS = 200;

/** Literal seek over an already authorized immutable snapshot; offsets are UTF-16. */
export function readResearchEvidencePassage(
  text: string,
  input: Pick<EvidenceReadInput, "startOffset" | "limit" | "query">,
): { startOffset: number; text: string; totalLength: number; matchOffset?: number } | null {
  let startOffset = input.startOffset;

  let matchOffset: number | undefined;

  if (input.query) {
    const literal = input.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    // Match the original string: lowercasing the whole document can change its
    // length (for example U+0130), corrupting citation offsets after that point.
    const match = new RegExp(literal, "iu").exec(text.slice(input.startOffset));

    if (!match) {
      return null;
    }

    matchOffset = input.startOffset + match.index;
    const leadingCharacters = Math.min(
      MAX_LEADING_CONTEXT_CHARACTERS,
      Math.max(0, input.limit - match[0].length),
    );

    startOffset = Math.max(input.startOffset, matchOffset - leadingCharacters);

    if (/[\uDC00-\uDFFF]/u.test(text[startOffset] ?? "")) {
      startOffset += 1;
    }
  }

  return {
    startOffset,
    text: text.slice(startOffset, startOffset + input.limit),
    totalLength: text.length,
    ...(matchOffset === undefined ? {} : { matchOffset }),
  };
}
