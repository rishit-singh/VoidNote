import { z } from "zod";

import { summaryAnalysisSchema } from "../../../contracts/analysis";
import {
  createAssistantArtifactSchema,
  rememberAssistantMemorySchema,
} from "../../../contracts/assistant";
import { researchLookupInputSchema } from "../../../contracts/research/lookup";
import {
  type AssistantToolName,
  assistantToolSchemas,
  assistantToolSchemasV3,
  assistantToolSchemasV6,
  historicalAssistantTools,
  transcriptReadInputSchema,
} from "./historical";

const sourceRefsSchema = z.array(z.string().min(1).max(80)).max(30);

// The service still consumes these domain-shaped inputs after handle resolution.
export const resolvedSourceWriteSchemas: Partial<Record<AssistantToolName, z.ZodType>> = {
  artifact_create: assistantToolSchemas.artifact_create,
  contacts_create: assistantToolSchemasV3.contacts_create,
  contacts_update: assistantToolSchemasV3.contacts_update,
  memory_remember: assistantToolSchemas.memory_remember,
  memory_revise: assistantToolSchemas.memory_revise,
};

// Current wire fields use shared domain schemas, not a historical version bundle.
export const assistantToolSchemasV8 = {
  notes_search: assistantToolSchemasV3.notes_search,
  notes_get: assistantToolSchemasV3.notes_get,
  contacts_search: assistantToolSchemas.contacts_search,
  contacts_get: assistantToolSchemas.contacts_get,
  artifact_create: createAssistantArtifactSchema
    .omit({ operationId: true, sources: true })
    .strict()
    .extend({
      sourceRefs: sourceRefsSchema,
    }),
  artifact_get: assistantToolSchemas.artifact_get,
  history_search: assistantToolSchemas.history_search,
  memory_recall: assistantToolSchemas.memory_recall.extend({
    query: assistantToolSchemas.memory_recall.shape.query.describe(
      'Literal text, not semantic search. After zero hits, use a shorter phrase or "" to list scoped active memories before claiming absence.',
    ),
  }),
  memory_remember: rememberAssistantMemorySchema
    .omit({ operationId: true, sources: true })
    .strict()
    .extend({
      sourceRefs: sourceRefsSchema,
    })
    .refine((input) => input.provenance !== "source-supported" || input.sourceRefs.length > 0, {
      path: ["sourceRefs"],
      message: "Source-supported memory requires at least one source reference.",
    }),
  memory_invalidate: assistantToolSchemas.memory_invalidate,
  memory_revise: assistantToolSchemasV6.memory_revise
    .omit({ sources: true })
    .strict()
    .extend({
      sourceRefs: sourceRefsSchema.describe(
        "Independent source handles only; empty is allowed for user-authored corrections.",
      ),
    }),
  contacts_create: assistantToolSchemasV3.contacts_create
    .omit({ sources: true })
    .strict()
    .extend({
      sourceRefs: sourceRefsSchema.min(1),
    }),
  contacts_update: z
    .object({
      personId: assistantToolSchemasV3.contacts_update.shape.personId,
      expectedPersonRevision: assistantToolSchemasV3.contacts_update.shape.expectedPersonRevision,
      expectedContactRevision: assistantToolSchemasV3.contacts_update.shape.expectedContactRevision,
      fields: assistantToolSchemasV3.contacts_update.shape.fields,
      sourceRefs: sourceRefsSchema.min(1),
    })
    .strict(),
  context_read: assistantToolSchemasV6.context_read,
  transcript_read: transcriptReadInputSchema.safeExtend({ cursor: z.string().max(80).optional() }),
  research_lookup: researchLookupInputSchema,
  research_get: assistantToolSchemasV6.research_get,
  research_dispatch: assistantToolSchemasV6.research_dispatch,
  research_status: assistantToolSchemasV6.research_status,
  research_cancel: assistantToolSchemasV6.research_cancel,
  work_list: assistantToolSchemasV6.work_list,
};

export const toolDescriptionsV8 = {
  ...historicalAssistantTools("assistant-skills-v6").descriptions,
  artifact_create:
    "Save a requested artifact using sourceRefs returned by reads in this turn. Empty evidence is allowed only where the requested artifact contract permits it; annotation requires evidence from its destination note.",
  contacts_create:
    "Create a requested profile. Supply sourceRefs from current reads for every sourced fact; the source handles must be from this turn.",
  contacts_update:
    "Update supported fields using the exact personRevision and contactRevision returned by contacts_get, plus independent sourceRefs from this turn. Never use the target profile as its own evidence.",
  memory_remember:
    "Save explicitly requested, supported memory. Use sourceRefs returned by reads in this turn; user-stated preferences may have no sources.",
  memory_revise:
    "Revise using the exact memory revision and independent sourceRefs from this turn. Never cite the target memory itself; user-authored corrections may use no sources.",
};

export const assistantNoteReadSchemaV9 = z
  .object({
    noteId: z.uuid(),
    section: z
      .enum(["authored", "summary", "summary-evidence", "annotations", "transcript"])
      .default("summary"),
    summaryJobId: z.uuid().optional(),
    summarySections: z.array(summaryAnalysisSchema.keyof()).min(1).max(13).optional(),
    quoteIds: z.array(z.string().min(1).max(160)).max(20).optional(),
    evidenceIds: z.array(z.uuid()).max(20).optional(),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(40).default(10),
    length: z.number().int().min(1).max(12_000).default(12_000),
    cursor: z.string().max(2000).optional(),
  })
  .strict()
  .superRefine((input, context) => {
    const evidence = input.section === "summary-evidence";

    if (
      evidence &&
      (!input.summaryJobId || !(input.quoteIds?.length || input.evidenceIds?.length))
    ) {
      context.addIssue({
        code: "custom",
        message: "Summary evidence requires summaryJobId and selected quoteIds or evidenceIds.",
      });
    }

    if (input.section === "summary" && input.offset > 0 && !input.summaryJobId) {
      context.addIssue({
        code: "custom",
        message: "Summary continuation requires the returned summaryJobId.",
      });
    }

    if (
      (!evidence && (input.quoteIds !== undefined || input.evidenceIds !== undefined)) ||
      (input.section !== "summary" && input.summarySections !== undefined) ||
      (!["summary", "summary-evidence"].includes(input.section) && input.summaryJobId !== undefined)
    ) {
      context.addIssue({ code: "custom", message: "Selection fields do not match the section." });
    }

    if (["summary", "summary-evidence", "annotations"].includes(input.section) && input.cursor) {
      context.addIssue({ code: "custom", message: "Use nextOffset for selected saved evidence." });
    }
  });

export const assistantToolSchemasV9 = {
  ...assistantToolSchemasV8,
  notes_get: assistantNoteReadSchemaV9,
};

export const toolDescriptionsV9 = {
  ...toolDescriptionsV8,
  notes_get:
    "Read selected saved Summary sections first (default quickSummary). Retain summaryJobId for subsequent pages and summary-evidence reads selecting exact quoteIds or evidenceIds. Stale Summary returns metadata only with stale_summary; use current filtered transcript_read instead. annotations discovers this actor's saved annotations on the note; use artifact_get for selected content. Read authored text or filtered transcript_read only for remaining gaps. Offset/limit page selected items; follow nextOffset, respect omissions and never reread identical pages.",
};
