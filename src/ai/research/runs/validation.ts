export type ResearchRunEvidence = {
  sourceId: string;
  url: string;
  text: string;
  retrievedAt: string;
};

export type ResearchRunCitation = {
  sourceId: string;
  url: string;
  excerpt: string;
  startOffset: number;
  endOffset: number;
  retrievedAt: string;
};

/** Validate literal, exact citations; semantic entailment remains an explicit
 * review limitation and is never implied by this deterministic check. */
export function validateRunCitations(
  citations: ResearchRunCitation[],
  sources: ResearchRunEvidence[],
) {
  const byId = new Map(sources.map((source) => [source.sourceId, source]));

  for (const citation of citations) {
    const source = byId.get(citation.sourceId);

    if (!source || source.url !== citation.url || source.retrievedAt !== citation.retrievedAt) {
      return { valid: false as const, reason: "unknown-or-mismatched-source" };
    }

    if (
      !Number.isSafeInteger(citation.startOffset) ||
      !Number.isSafeInteger(citation.endOffset) ||
      citation.startOffset < 0 ||
      citation.endOffset <= citation.startOffset ||
      citation.endOffset > source.text.length ||
      source.text.slice(citation.startOffset, citation.endOffset) !== citation.excerpt
    ) {
      return { valid: false as const, reason: "excerpt-offset-mismatch" };
    }
  }

  return { valid: true as const };
}

/** Resolve only unambiguous literal excerpts in already-authorized snapshots.
 * String offsets deliberately use JavaScript UTF-16 units, like the validator.
 */
export function resolveRunCitations(
  citations: ResearchRunCitation[],
  sources: ResearchRunEvidence[],
) {
  const byId = new Map(sources.map((source) => [source.sourceId, source]));

  const resolved: ResearchRunCitation[] = [];

  for (const [citationIndex, citation] of citations.entries()) {
    const source = byId.get(citation.sourceId);

    if (!source || source.url !== citation.url || source.retrievedAt !== citation.retrievedAt) {
      return { valid: false as const, reason: "unknown-or-mismatched-source", citationIndex };
    }

    if (validateRunCitations([citation], [source]).valid) {
      resolved.push(citation);
      continue;
    }

    const startOffset = citation.excerpt.length ? source.text.indexOf(citation.excerpt) : -1;

    if (startOffset < 0) {
      return { valid: false as const, reason: "excerpt-not-found", citationIndex };
    }

    // Advance one unit, not excerpt.length: overlapping occurrences are ambiguous too.
    if (source.text.indexOf(citation.excerpt, startOffset + 1) !== -1) {
      return { valid: false as const, reason: "ambiguous-excerpt-offset", citationIndex };
    }

    resolved.push({
      ...citation,
      startOffset,
      endOffset: startOffset + citation.excerpt.length,
    });
  }

  const validation = validateRunCitations(resolved, sources);

  return validation.valid ? { valid: true as const, citations: resolved } : validation;
}

export function classifyResearchTemporalScope(
  mode: "current" | "historical" | "unspecified",
  asOf?: string,
) {
  if (mode === "historical") {
    return { mode, asOf: asOf ?? null };
  }

  if (mode === "current") {
    return { mode, asOf: null };
  }

  return { mode, asOf: null };
}
