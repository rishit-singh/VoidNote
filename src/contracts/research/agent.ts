import { z } from "zod";

import { summaryResearchTargetsSchema } from "../analysis/research-targets";
import { savedSummarySchema } from "../analysis/summaries";
import {
  RESEARCH_MAIN_QUESTION_MAX_CHARACTERS,
  type ResearchRunFinding,
  researchRunFindingSchema,
} from "./runs";

export const researchAgentScopeSchema = z
  .object({
    runId: z.uuid(),
    workspaceId: z.uuid(),
    actorId: z.uuid(),
    operationId: z.string().min(1).max(200),
    question: z.string().min(1).max(RESEARCH_MAIN_QUESTION_MAX_CHARACTERS),
    questions: z
      .array(
        z
          .object({
            id: z.uuid(),
            // Persisted questions include the accepted main question as well as subquestions.
            question: z.string().min(1).max(RESEARCH_MAIN_QUESTION_MAX_CHARACTERS),
            key: z
              .string()
              .regex(/^[a-zA-Z0-9_-]{1,64}$/)
              .optional(),
            maxAgeDays: z.number().int().min(1).max(3650).optional(),
          })
          .strict(),
      )
      .max(12),
    noteId: z.uuid().nullable(),
    personId: z.uuid().nullable(),
    summaryContext: z
      .object({
        summary: savedSummarySchema,
        snapshotId: z.uuid(),
        claims: summaryResearchTargetsSchema.shape.claims,
      })
      .strict()
      .optional(),
    sourceUrls: z.array(z.url().max(2048)).max(6),
    discoverSources: z.boolean(),
    timeframe: z
      .object({
        mode: z.enum(["current", "historical", "unspecified"]),
        asOf: z.iso.datetime().optional(),
      })
      .strict(),
    maxAgeDays: z.number().int().min(1).max(3650).optional(),
  })
  .strict();
export type ResearchAgentScope = z.infer<typeof researchAgentScopeSchema>;

export const evidenceLookupInputSchema = z
  .object({
    query: z.string().trim().max(300).default(""),
    limit: z.number().int().min(1).max(6).default(4),
  })
  .strict();
export const evidenceReadInputSchema = z
  .object({
    sourceId: z.uuid(),
    startOffset: z.number().int().nonnegative(),
    limit: z.number().int().min(1).max(4000).default(2000),
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Optional case-insensitive literal substring to seek at or after startOffset in the saved snapshot. Returns an exact passage around the first match, not a generated answer.",
      ),
  })
  .strict()
  .refine((input) => !input.query || input.query.length <= input.limit, {
    message: "The passage limit must fit the literal query.",
    path: ["limit"],
  });
export const searchSourcesInputSchema = z
  .object({ query: z.string().trim().min(3).max(500) })
  .strict();
export const retrieveSourceInputSchema = z.object({ url: z.url().max(2048) }).strict();
export const researchMemoryRecallInputSchema = z
  .object({
    query: z.string().trim().max(300).default(""),
    limit: z.number().int().min(1).max(10).default(5),
  })
  .strict();
export const recordFindingsInputSchema = z
  .object({
    findings: z.array(researchRunFindingSchema.omit({ id: true, question: true })).max(12),
    gaps: z.array(z.string().trim().min(1).max(500)).max(12),
  })
  .strict();
export const publishReportInputSchema = z
  .object({
    answer: z.string().trim().min(1).max(12_000),
    quality: z.enum(["answered", "partial", "conflicting", "insufficient-evidence"]),
    findings: z.array(researchRunFindingSchema.omit({ id: true, question: true })).max(12),
    gaps: z.array(z.string().trim().min(1).max(500)).max(12),
    stopReason: z.enum(["evidence-sufficient", "insufficient-evidence", "limit-reached"]),
  })
  .strict();

export type ResearchAgentFindingInput = Omit<ResearchRunFinding, "id" | "question">;
export type ResolvedResearchAgentFinding = ResearchRunFinding;

export const researchAgentToolSchemas = {
  evidence_lookup: evidenceLookupInputSchema,
  evidence_read: evidenceReadInputSchema,
  search_sources: searchSourcesInputSchema,
  retrieve_source: retrieveSourceInputSchema,
  record_findings: recordFindingsInputSchema,
  publish_report: publishReportInputSchema,
} as const;

export type EvidenceLookupInput = z.infer<typeof evidenceLookupInputSchema>;
export type EvidenceReadInput = z.infer<typeof evidenceReadInputSchema>;
export type SearchSourcesInput = z.infer<typeof searchSourcesInputSchema>;
export type RetrieveSourceInput = z.infer<typeof retrieveSourceInputSchema>;
export type RecordFindingsInput = z.infer<typeof recordFindingsInputSchema>;
export type PublishReportInput = z.infer<typeof publishReportInputSchema>;

export type ResearchAgentToolFailure = {
  ok: false;
  code:
    | "invalid-input"
    | "out-of-scope"
    | "not-found"
    | "stale-evidence"
    | "temporal-ineligible"
    | "unavailable";
  message: string;
};
