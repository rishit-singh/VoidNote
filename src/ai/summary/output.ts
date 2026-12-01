import type { z } from "zod";

import { type SummaryAnalysis, summaryAnalysisV1Schema } from "../../contracts/analysis";
import type { SummaryResearchTargets } from "../../contracts/analysis/research-targets";
import { summaryUsesMentionProfiles } from "../../contracts/analysis/summaries";
import type { SummaryContext } from "../context";
import { validateSummaryAnalysis } from "../context";
import {
  projectParsedSummaryDraft,
  projectSummaryResearchTargets,
  summaryDraftSchema,
  summaryDraftV6Schema,
  summaryDraftV7Schema,
  summaryDraftV9Schema,
  summaryDraftV10Schema,
  summaryDraftV11Schema,
} from "./draft";
import type { SummaryPromptVersion } from "./instructions";
import { projectSummaryEvidence } from "./projection";
import { collectSummaryResearchTargets } from "./research-targets";
import { SummaryDraftValidationError, SummaryOutputValidationError } from "./validation-error";

export { SummaryOutputValidationError };

type Publication = { analysis: SummaryAnalysis; researchTargets: SummaryResearchTargets | null };

function contract<S extends z.ZodObject>(
  schema: S,
  project: (draft: z.output<S>, context: SummaryContext, maxBytes: number) => Publication,
) {
  return {
    schema,
    interpret: (input: unknown, context: SummaryContext, maxBytes: number) =>
      project(schema.parse(input), context, maxBytes),
  };
}

function conciseDraft(
  draft: z.output<typeof summaryDraftSchema>,
  context: SummaryContext,
): Publication {
  return { analysis: projectParsedSummaryDraft(draft, context), researchTargets: null };
}

function excerptContract(version: SummaryResearchTargets["version"]) {
  return contract(summaryDraftV11Schema, (draft, context, maxBytes) => {
    const evidence = projectSummaryEvidence(context);

    function witnesses(ids: number[], reason: "action" | "citation") {
      return ids.map((id) => {
        const citation = evidence.citations.get(id);
        if (!citation) {
          throw new SummaryDraftValidationError(reason, "Unknown excerpt ID.");
        }

        return citation;
      });
    }

    const claims = draft.claims.map((claim) => ({
      ...claim,
      support: witnesses(claim.support, "citation"),
    }));
    const actionCandidates = draft.actionCandidates.map((candidate) => {
      const ownerPersonId = evidence.profileIds.get(candidate.ownerPersonId ?? "") ?? null;
      if (candidate.ownerPersonId !== null && ownerPersonId === null) {
        throw new SummaryDraftValidationError("action", "Unknown owner profile.");
      }

      return {
        ...candidate,
        ownerPersonId,
        commitmentEvidence: witnesses(candidate.commitmentEvidence, "action"),
        ownerEvidence: witnesses(candidate.ownerEvidence, "action"),
        dueDateEvidence: witnesses(candidate.dueDateEvidence, "action"),
      };
    });

    return {
      analysis: projectParsedSummaryDraft(
        { ...draft, claims, actionCandidates },
        context,
        "pinned-mention",
      ),
      researchTargets: collectSummaryResearchTargets(draft.researchTargets, context, {
        ...evidence,
        maxBytes,
        version,
      }),
    };
  });
}

const historical = contract(summaryAnalysisV1Schema, (analysis, context) => ({
  analysis: validateSummaryAnalysis(analysis, context),
  researchTargets: null,
}));
const concise = contract(summaryDraftV7Schema, conciseDraft);
const subjectAware = excerptContract("summary-research-v2");
const contracts = {
  "summary-v1": historical,
  "summary-v2": historical,
  "summary-v3": historical,
  "summary-v4": historical,
  "summary-v5": contract(summaryDraftSchema, conciseDraft),
  "summary-v6": contract(summaryDraftV6Schema, conciseDraft),
  "summary-v7": concise,
  "summary-v8": concise,
  "summary-v9": contract(summaryDraftV9Schema, (draft, context) => ({
    analysis: projectParsedSummaryDraft(draft, context),
    researchTargets: projectSummaryResearchTargets(draft.researchTargets, context),
  })),
  "summary-v10": contract(summaryDraftV10Schema, (draft, context) => ({
    analysis: projectParsedSummaryDraft(draft, context, "pinned-mention"),
    researchTargets: collectSummaryResearchTargets(draft.researchTargets, context),
  })),
  "summary-v11": excerptContract("summary-research-v1"),
  "summary-v12": subjectAware,
  "summary-v13": subjectAware,
} satisfies Record<SummaryPromptVersion, unknown>;

function pinnedContract(version: string) {
  if (!Object.hasOwn(contracts, version)) {
    throw new Error(`Unsupported summary prompt version: ${version}`);
  }

  return contracts[version as keyof typeof contracts];
}

export function summaryModelOutputSchema(version: string): z.ZodObject {
  return pinnedContract(version).schema;
}

export function interpretSummaryPublication(
  version: string,
  input: unknown,
  context: SummaryContext,
  maxOutputBytes: number,
): Publication {
  const selected = pinnedContract(version);
  const bytes = new TextEncoder();
  if (bytes.encode(JSON.stringify(input)).length > maxOutputBytes) {
    throw new SummaryOutputValidationError("inputBytes");
  }

  let publication: Publication;
  try {
    publication = selected.interpret(input, context, maxOutputBytes);
  } catch (error) {
    // Validation diagnostics may contain private source or model text.
    if (summaryUsesMentionProfiles(version)) {
      throw new SummaryOutputValidationError(
        error instanceof SummaryDraftValidationError ? error.reason : "shape",
      );
    }

    throw new SummaryOutputValidationError();
  }

  if (bytes.encode(JSON.stringify(publication.analysis)).length > maxOutputBytes) {
    throw new SummaryOutputValidationError("analysisBytes");
  }

  return publication;
}
