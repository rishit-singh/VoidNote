import { z } from "zod";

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
