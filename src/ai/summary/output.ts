import type { z } from "zod";

import { type SummaryAnalysis, summaryAnalysisV1Schema } from "../../contracts/analysis";
import type { SummaryResearchTargets } from "../../contracts/analysis/research-targets";
import { summaryUsesMentionProfiles } from "../../contracts/analysis/summaries";
import { reportDiagnostic } from "../../telemetry/diagnostics";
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

function excerptContract(
  version: SummaryResearchTargets["version"],
  optionalActions: "strict" | "isolate" = "strict",
) {
  return contract(summaryDraftV11Schema, (draft, context, maxBytes) => {
    const evidence = projectSummaryEvidence(context);
    const uncertainties = new Set<string>();
    let omittedAction = false;

    function omitAction() {
      omittedAction = true;
      uncertainties.add(
        "Some suggested next steps were omitted because their action evidence or claim references were invalid.",
      );
    }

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
    const actionCandidates = draft.actionCandidates.flatMap((candidate) => {
      const ownerPersonId = evidence.profileIds.get(candidate.ownerPersonId ?? "") ?? null;
      const unknownOwner = candidate.ownerPersonId !== null && ownerPersonId === null;
      if (unknownOwner) {
        if (optionalActions === "strict") {
          throw new SummaryDraftValidationError("action", "Unknown owner profile.");
        }

        uncertainties.add("Some proposed action owners could not be linked to known profiles.");
      }

      try {
        const commitmentEvidence = witnesses(candidate.commitmentEvidence, "action");
        const ownerEvidence = witnesses(candidate.ownerEvidence, "action");
        const dueDateEvidence = witnesses(candidate.dueDateEvidence, "action");

        return [
          {
            ...candidate,
            ownerPersonId,
            commitmentEvidence,
            ownerEvidence: unknownOwner ? [] : ownerEvidence,
            dueDateEvidence,
          },
        ];
      } catch (error) {
        if (
          optionalActions !== "isolate" ||
          !(error instanceof SummaryDraftValidationError) ||
          error.reason !== "action"
        ) {
          throw error;
        }

        omitAction();

        return [];
      }
    });

    const analysis = projectParsedSummaryDraft(
      { ...draft, claims, actionCandidates },
      context,
      "pinned-mention",
      optionalActions === "isolate" ? omitAction : undefined,
    );
    if (uncertainties.size) {
      analysis.uncertainties = [...uncertainties, ...analysis.uncertainties];
    }

    const publication = {
      analysis,
      researchTargets: collectSummaryResearchTargets(draft.researchTargets, context, {
        ...evidence,
        maxBytes,
        version,
      }),
    };
    if (uncertainties.size) {
      reportDiagnostic({
        operation: "summary.actions",
        outcome: "skipped",
        scope: { workspaceId: context.workspaceId, noteId: context.source.noteId },
        details: {
          stage: "publication",
          reason: omittedAction ? "invalid-optional-action" : "unknown-owner-profile",
        },
      });
    }

    return publication;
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
  "summary-v14": excerptContract("summary-research-v2", "isolate"),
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
