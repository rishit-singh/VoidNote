import { z } from "zod";

import type { Citation, SummaryAnalysis } from "../../contracts/analysis";
import { citationSchema, summaryAnalysisSchema } from "../../contracts/analysis";
import {
  type SummaryResearchTargets,
  summaryResearchTargetsV1Schema,
} from "../../contracts/analysis/research-targets";
import { idSchema } from "../../contracts/workspace";
import type { SummaryContext } from "../context";
import { validateSummaryAnalysis, validateSummaryContext } from "../context";
import { summaryWordBudget, summaryWordCount } from "./limits.ts";
import { SummaryDraftValidationError } from "./validation-error";

const claimIdSchema = z.string().min(1).max(80);
const witnessesSchema = z.array(citationSchema).max(10);

// Private v5 model contract. Context-dependent checks belong in the projection,
// leaving the model schema strict and representable as JSON Schema.
export const summaryDraftSchema = z
  .object({
    claims: z
      .array(
        z
          .object({
            id: claimIdSchema,
            text: z.string().min(1).max(1000),
            support: z.array(citationSchema).min(1).max(10),
          })
          .strict(),
      )
      .min(1)
      .max(40),
    quickSummary: z.array(claimIdSchema).min(1).max(3),
    detailedSummary: z.array(claimIdSchema).min(1).max(4),
    decisions: z.array(claimIdSchema).max(12),
    actionCandidates: z
      .array(
        z
          .object({
            claimId: claimIdSchema,
            disposition: z.enum([
              "commitment",
              "assignment",
              "proposal",
              "question",
              "status",
              "rejected",
            ]),
            commitmentEvidence: witnessesSchema,
            ownerPersonId: idSchema.nullable(),
            ownerEvidence: witnessesSchema,
            dueDate: z.string().min(1).max(100).nullable(),
            dueDateEvidence: witnessesSchema,
          })
          .strict(),
      )
      .max(12),
    keywords: z.array(z.string().min(1).max(100)).max(12),
    keyMoments: z
      .array(z.object({ title: z.string().min(1).max(200), claimId: claimIdSchema }).strict())
      .max(2),
    uncertainties: z.array(z.string().min(1).max(2000)).max(6),
  })
  .strict();

// Only v6 adds model-facing guidance. Keep the v5 JSON Schema and projection
// unchanged; descriptions clarify the contract without accepting or repairing prose.
export const summaryDraftV6Schema = summaryDraftSchema.extend({
  quickSummary: summaryDraftSchema.shape.quickSummary.describe(
    'Existing claims[].id values only, for example ["c1"]. Never prose or claim objects.',
  ),
  detailedSummary: summaryDraftSchema.shape.detailedSummary.describe(
    'Existing claims[].id values only, for example ["c2"]. Use distinct claims from quickSummary; never prose or claim objects.',
  ),
  decisions: summaryDraftSchema.shape.decisions.describe(
    'Existing claims[].id values for established decisions only, for example ["c3"]. Put decision prose in claims[].text, not here. Every ID must match a claim. Use [] if none.',
  ),
});

export const summaryDraftV7Schema = summaryDraftV6Schema.extend({
  quickSummary: z
    .array(claimIdSchema)
    .length(1)
    .describe(
      'Exactly one existing claims[].id, for example ["c1"]. Select a short supported claim within the rendered total word budget. Never prose or claim objects.',
    ),
  detailedSummary: z
    .array(claimIdSchema)
    .max(1)
    .describe(
      "Zero or one existing claims[].id, distinct from quickSummary. Use [] unless a nonduplicated detail fits the remaining rendered word budget. Never prose or claim objects.",
    ),
});

export const summaryDraftV9Schema = summaryDraftV7Schema.extend({
  researchTargets: summaryResearchTargetsV1Schema,
});

// Think validates this before publication. Keep the exact optional value for
// byte accounting and per-target validation; never preprocess it to an empty list.
export const summaryDraftV10Schema = summaryDraftV7Schema.extend({
  researchTargets: z
    .unknown()
    .optional()
    .describe("Separate cited research inventory as specified in the instructions."),
});

const excerptIds = z.array(z.number().int().positive()).max(10);
export const summaryDraftV11Schema = summaryDraftV10Schema.extend({
  claims: z
    .array(summaryDraftSchema.shape.claims.element.extend({ support: excerptIds.min(1) }))
    .min(1)
    .max(6),
  actionCandidates: z
    .array(
      summaryDraftSchema.shape.actionCandidates.element.extend({
        commitmentEvidence: excerptIds,
        ownerPersonId: z
          .string()
          .regex(/^p[1-9]\d*$/u)
          .nullable(),
        ownerEvidence: excerptIds,
        dueDateEvidence: excerptIds,
      }),
    )
    .max(2),
});

export function projectSummaryResearchTargets(
  targets: SummaryResearchTargets,
  context: SummaryContext,
) {
  const evidence = new Map(context.passages.map((passage) => [passage.evidenceId, passage.text]));
  const people = new Map(context.people.map((person) => [person.personId, person]));
  const keys = new Set<string>();
  for (const target of [...targets.people, ...targets.claims]) {
    if (keys.has(target.key)) {
      throw new Error("Duplicate research target identity.");
    }

    keys.add(target.key);
    for (const citation of target.citations) {
      if (!citation.quote.trim() || !evidence.get(citation.evidenceId)?.includes(citation.quote)) {
        throw new Error("Research target citation is outside the snapshot.");
      }
    }
  }

  const personKeys = new Set(targets.people.map((person) => person.key));
  for (const person of targets.people) {
    if (person.personId === null) {
      continue;
    }

    const profile = people.get(person.personId);

    if (!profile) {
      throw new Error("Research person is outside the pinned snapshot.");
    }

    // The snapshot has canonical names, not aliases or a mention-resolution map.
    // A cited passage's speaker is not necessarily the person mentioned in it.
    // These are necessary identity anchors, not proof of semantic identity.
    if (
      person.name !== profile.displayName ||
      context.people.filter((candidate) => candidate.displayName === profile.displayName).length !==
        1 ||
      !person.citations.some((citation) => containsDisplayName(citation.quote, profile.displayName))
    ) {
      throw new Error("Research person lacks a matching snapshot name and cited name anchor.");
    }
  }

  for (const claim of targets.claims) {
    if (
      new Set(claim.personKeys).size !== claim.personKeys.length ||
      claim.personKeys.some((key) => !personKeys.has(key))
    ) {
      throw new Error("Research claim has invalid subject identities.");
    }
  }

  return targets;
}

export function containsDisplayName(text: string, name: string, quote = text): boolean {
  if (!name.trim() || !quote.includes(name)) {
    return false;
  }

  let quoteStart = text.indexOf(quote);
  if (quoteStart === -1) {
    return false;
  }

  let offset = text.indexOf(name, quoteStart);

  while (offset !== -1) {
    const end = offset + name.length;
    if (end > quoteStart + quote.length) {
      // Seek the next exact quotation that could contain this occurrence.
      // Both cursors advance, even for repeated or overlapping quotations.
      quoteStart = text.indexOf(quote, end - quote.length);
      if (quoteStart === -1) {
        return false;
      }

      if (offset < quoteStart) {
        offset = text.indexOf(name, quoteStart);
      }

      continue;
    }

    // Two UTF-16 units contain the adjacent code point, including a surrogate
    // pair. Anchor the tests so only the immediate neighbor affects the match.
    const before = text.slice(Math.max(0, offset - 2), offset);
    const after = text.slice(end, end + 2);

    // Literal, case-sensitive name boundaries only: Ada must not match Adam.
    // This is not a test of assignment, reference resolution or entailment.
    if (!/[\p{L}\p{N}\p{M}_]$/u.test(before) && !/^[\p{L}\p{N}\p{M}_]/u.test(after)) {
      return true;
    }

    offset = text.indexOf(name, offset + 1);
  }

  return false;
}

export function uniquelyNamesProfile(
  context: SummaryContext,
  name: string,
  personId: string,
): boolean {
  const matches = context.people.filter((profile) => profile.displayName === name);

  return matches.length === 1 && !matches[0]!.mentionAmbiguous && matches[0]!.personId === personId;
}

function distinctCitations(items: Citation[]): Citation[] {
  const seen = new Set<string>();

  return items.filter((citation) => {
    const key = JSON.stringify([citation.evidenceId, citation.quote]);

    if (seen.has(key)) {
      return false;
    }

    seen.add(key);

    return true;
  });
}

export function projectSummaryDraft(input: unknown, snapshot: SummaryContext): SummaryAnalysis {
  return projectParsedSummaryDraft(summaryDraftSchema.parse(input), snapshot);
}

export function projectSummaryDraftV7(input: unknown, snapshot: SummaryContext): SummaryAnalysis {
  return projectParsedSummaryDraft(summaryDraftV7Schema.parse(input), snapshot);
}

export function projectParsedSummaryDraft(
  draft: z.infer<typeof summaryDraftSchema>,
  snapshot: SummaryContext,
  ownerNameAnchor: "quote-only" | "pinned-mention" = "quote-only",
  onInvalidAction?: () => void,
): SummaryAnalysis {
  const context = validateSummaryContext(snapshot);
  const passages = new Map(context.passages.map((passage) => [passage.evidenceId, passage]));
  const people = new Map(context.people.map((person) => [person.personId, person]));
  const claims = new Map<string, (typeof draft.claims)[number]>();
  const texts = new Set<string>();

  function citations(items: Citation[], reason: "citation" | "action") {
    for (const citation of items) {
      const passage = passages.get(citation.evidenceId);

      if (!passage || !citation.quote.trim() || !passage.text.includes(citation.quote)) {
        throw new SummaryDraftValidationError(
          reason,
          "Summary draft citation does not resolve to an exact snapshot quotation.",
        );
      }
    }
  }

  for (const claim of draft.claims) {
    if (!claim.id.trim() || !claim.text.trim()) {
      throw new SummaryDraftValidationError(
        "claims",
        "Summary draft claim IDs and text must not be blank.",
      );
    }

    if (claims.has(claim.id)) {
      throw new SummaryDraftValidationError(
        "claims",
        "Summary draft contains duplicate claim IDs.",
      );
    }

    if (texts.has(claim.text)) {
      throw new SummaryDraftValidationError(
        "claims",
        "Summary draft contains duplicate claim text.",
      );
    }

    citations(claim.support, "citation");
    claims.set(claim.id, claim);
    texts.add(claim.text);
  }

  function claimFor(id: string) {
    const claim = claims.get(id);

    if (!claim) {
      throw new SummaryDraftValidationError(
        "claims",
        "Summary draft contains a dangling claim ID.",
      );
    }

    return claim;
  }

  function selection(ids: string[], section: string) {
    if (new Set(ids).size !== ids.length) {
      throw new SummaryDraftValidationError(
        "claims",
        `Summary draft contains duplicate selected IDs in ${section}.`,
      );
    }

    for (const id of ids) {
      claimFor(id);
    }
  }

  selection(draft.quickSummary, "quickSummary");
  selection(draft.detailedSummary, "detailedSummary");
  selection(draft.decisions, "decisions");
  if (!onInvalidAction) {
    selection(
      draft.actionCandidates.map((candidate) => candidate.claimId),
      "actionCandidates",
    );
  }

  selection(
    draft.keyMoments.map((moment) => moment.claimId),
    "keyMoments",
  );

  if (draft.quickSummary.some((id) => draft.detailedSummary.includes(id))) {
    throw new SummaryDraftValidationError(
      "claims",
      "Summary draft reuses a claim across quick and detailed summaries.",
    );
  }

  function validateAction(candidate: (typeof draft.actionCandidates)[number]) {
    if (
      onInvalidAction &&
      (!claims.has(candidate.claimId) ||
        draft.actionCandidates.filter((other) => other.claimId === candidate.claimId).length > 1)
    ) {
      throw new SummaryDraftValidationError(
        "action",
        "Summary draft action has a missing or repeated claim reference.",
      );
    }

    citations(candidate.commitmentEvidence, "action");
    citations(candidate.ownerEvidence, "action");
    citations(candidate.dueDateEvidence, "action");

    const publishable =
      candidate.disposition === "commitment" || candidate.disposition === "assignment";

    if (publishable && candidate.commitmentEvidence.length === 0) {
      throw new SummaryDraftValidationError(
        "action",
        "Summary draft commitment or assignment requires commitment evidence.",
      );
    }

    if (candidate.ownerPersonId === null) {
      if (candidate.ownerEvidence.length !== 0) {
        throw new SummaryDraftValidationError(
          "action",
          "Summary draft null owner must have no owner evidence.",
        );
      }
    } else {
      const person = people.get(candidate.ownerPersonId);

      if (!person) {
        throw new SummaryDraftValidationError(
          "action",
          "Summary draft references a person outside the snapshot.",
        );
      }

      if (candidate.ownerEvidence.length === 0) {
        throw new SummaryDraftValidationError(
          "action",
          "Summary draft owner requires owner evidence.",
        );
      }

      // This checks an identity anchor, not who semantically owns an action.
      // Even a literal name mention or assigned speaker can quote someone else.
      const anchored = candidate.ownerEvidence.some((citation) => {
        const passage = passages.get(citation.evidenceId)!;

        if (
          passage.assignment.kind === "person" &&
          passage.assignment.personId === person.personId
        ) {
          return true;
        }

        if (ownerNameAnchor === "pinned-mention") {
          return (
            uniquelyNamesProfile(context, person.displayName, person.personId) &&
            containsDisplayName(passage.text, person.displayName, citation.quote)
          );
        }

        return containsDisplayName(citation.quote, person.displayName);
      });

      if (!anchored) {
        throw new SummaryDraftValidationError(
          "action",
          "Summary draft owner evidence lacks an assigned person or exact name.",
        );
      }
    }

    if (candidate.dueDate === null) {
      if (candidate.dueDateEvidence.length !== 0) {
        throw new SummaryDraftValidationError(
          "action",
          "Summary draft null due date must have no due date evidence.",
        );
      }
    } else if (!candidate.dueDate.trim() || candidate.dueDateEvidence.length === 0) {
      throw new SummaryDraftValidationError(
        "action",
        "Summary draft due date requires a nonblank date and due date evidence.",
      );
    }

    if (
      onInvalidAction &&
      publishable &&
      !summaryAnalysisSchema.shape.nextSteps.element.safeParse(projectAction(candidate)).success
    ) {
      throw new SummaryDraftValidationError(
        "action",
        "Summary draft action exceeds the published action contract.",
      );
    }
  }

  const actionCandidates = draft.actionCandidates.filter((candidate) => {
    try {
      validateAction(candidate);

      return true;
    } catch (error) {
      // Only a classified, candidate-local validation failure is optional.
      // Snapshot/core validation and unexpected failures still abort publication.
      if (
        !onInvalidAction ||
        !(error instanceof SummaryDraftValidationError) ||
        error.reason !== "action"
      ) {
        throw error;
      }

      onInvalidAction();

      return false;
    }
  });

  const { sourceWords, maxSummaryWords } = summaryWordBudget(context);
  const summaryWords = [...draft.quickSummary, ...draft.detailedSummary].reduce(
    (total, id) => total + summaryWordCount(claimFor(id).text),
    0,
  );

  if (summaryWords > maxSummaryWords) {
    throw new SummaryDraftValidationError(
      "compression",
      `Summary draft exceeds compression limit: ${summaryWords} summary words; maximum ${maxSummaryWords} for ${sourceWords} source words.`,
    );
  }

  function statement(id: string, witnesses: Citation[] = []) {
    const claim = claimFor(id);

    return {
      text: claim.text,
      citations: distinctCitations([...claim.support, ...witnesses]),
    };
  }

  function projectAction(candidate: (typeof draft.actionCandidates)[number]) {
    return {
      action: statement(candidate.claimId, [
        ...candidate.commitmentEvidence,
        ...candidate.ownerEvidence,
        ...candidate.dueDateEvidence,
      ]),
      ownerPersonId: candidate.ownerPersonId,
      dueDate: candidate.dueDate,
    };
  }

  const analysis: SummaryAnalysis = {
    quickSummary: draft.quickSummary.map((id) => statement(id)),
    detailedSummary: draft.detailedSummary.map((id) => statement(id)),
    decisions: draft.decisions.map((id) => statement(id)),
    nextSteps: actionCandidates
      .filter(
        (candidate) =>
          candidate.disposition === "commitment" || candidate.disposition === "assignment",
      )
      .map(projectAction),
    keywords: draft.keywords,
    keyMoments: draft.keyMoments.map((moment) => ({
      title: moment.title,
      significance: statement(moment.claimId),
    })),
    uncertainties: draft.uncertainties,
    participants: [],
    engagement: { observations: [], limitations: [] },
    agendaAssessment: [],
    memoryCandidates: [],
    overlapFindings: [],
  };

  return validateSummaryAnalysis(analysis, context);
}
