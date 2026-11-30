import type { z } from "zod";

import { type SummaryAnalysis, summaryAnalysisV1Schema } from "../../contracts/analysis";
import type { SummaryResearchTargets } from "../../contracts/analysis/research-targets";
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
} from "./draft";
import type { SummaryPromptVersion } from "./instructions";
import { collectSummaryResearchTargets } from "./research-targets";
import { SummaryDraftValidationError, SummaryOutputValidationError } from "./validation-error";

export { SummaryOutputValidationError };

type Publication = { analysis: SummaryAnalysis; researchTargets: SummaryResearchTargets | null };

function contract<S extends z.ZodObject>(
  schema: S,
  project: (draft: z.output<S>, context: SummaryContext) => Publication,
) {
  return {
    schema,
    interpret: (input: unknown, context: SummaryContext) => project(schema.parse(input), context),
  };
}

function conciseDraft(
  draft: z.output<typeof summaryDraftSchema>,
  context: SummaryContext,
): Publication {
  return { analysis: projectParsedSummaryDraft(draft, context), researchTargets: null };
}

const historical = contract(summaryAnalysisV1Schema, (analysis, context) => ({
  analysis: validateSummaryAnalysis(analysis, context),
  researchTargets: null,
}));
const concise = contract(summaryDraftV7Schema, conciseDraft);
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
    publication = selected.interpret(input, context);
  } catch (error) {
    // Validation diagnostics may contain private source or model text.
    if (version === "summary-v10") {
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
