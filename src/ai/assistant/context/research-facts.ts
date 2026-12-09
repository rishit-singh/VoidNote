import type { ContactResearchHistoryEntry } from "../../../contracts/research/contact-history";

const MAX_CONTACT_RESEARCH_FACTS = 8;

/** Bounded discovery projection. Full reports and exact citations remain in research_get. */
export function contactResearchFacts(
  history: ContactResearchHistoryEntry[],
  revisions: { personId: string; person: number; contact: number },
  discoveryOnly = false,
) {
  const facts = history
    .map((entry) => {
      if (entry.kind === "run") {
        return entry.run.findings.map((finding) => ({
          backend: "run" as const,
          researchId: entry.run.id,
          findingId: finding.id,
          key: entry.run.factRequests.find((fact) => fact.questionId === finding.questionId)?.key,
          maxAgeDays: entry.run.factRequests.find((fact) => fact.questionId === finding.questionId)
            ?.maxAgeDays,
          question: finding.question,
          outcome: finding.outcome,
          statement: finding.statement?.slice(0, 600) ?? null,
          statementTruncated: (finding.statement?.length ?? 0) > 600,
          classification: finding.classification,
          identityCurrent:
            entry.run.personId === revisions.personId
              ? entry.run.personRevision === revisions.person &&
                entry.run.contactRevision === revisions.contact
              : null,
          citations: finding.citations.slice(0, 2).map(({ sourceId, url, retrievedAt }) => ({
            sourceId,
            url,
            retrievedAt,
          })),
        }));
      }

      return entry.item.findings.map((finding) => ({
        backend: "batch" as const,
        researchId: entry.batchId,
        findingId: finding.key,
        key: finding.key,
        maxAgeDays: entry.item.requestedFacts.find((fact) => fact.key === finding.key)?.maxAgeDays,
        question: finding.question,
        outcome: finding.status,
        statement: finding.answer?.slice(0, 600) ?? null,
        statementTruncated: (finding.answer?.length ?? 0) > 600,
        classification: null,
        identityCurrent:
          entry.item.profileRevision === revisions.person &&
          entry.item.contactRevision === revisions.contact,
        citations: finding.citations.slice(0, 2).map(({ sourceId, url, retrievedAt }) => ({
          sourceId,
          url,
          retrievedAt,
        })),
      }));
    })
    .flat();

  return {
    items: facts.slice(0, MAX_CONTACT_RESEARCH_FACTS).map((finding) =>
      discoveryOnly
        ? {
            backend: finding.backend,
            researchId: finding.researchId,
            findingId: finding.findingId,
            key: finding.key,
            question: finding.question,
          }
        : finding,
    ),
    truncated: facts.length > MAX_CONTACT_RESEARCH_FACTS,
    evidence: discoveryOnly
      ? "Discovery metadata only. Read research_get before using findings or source citations."
      : "Read research_get for full findings and exact source citations.",
  };
}
