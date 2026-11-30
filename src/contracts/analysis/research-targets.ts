import { z } from "zod";

import { citationSchema } from "./evidence";

const targetKey = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const citations = z.array(citationSchema).min(1).max(10);
export const summaryResearchLimits = { people: 100, claims: 200, gaps: 20 } as const;

/** Extraction is separate from the compressed, historically frozen Summary DTO. */
const researchInventory = z
  .object({
    version: z.literal("summary-research-v1"),
    coverage: z.enum(["complete", "incomplete"]),
    gaps: z.array(z.string().min(1).max(500)).max(summaryResearchLimits.gaps),
    people: z
      .array(
        z
          .object({
            key: targetKey,
            name: z.string().min(1).max(200),
            personId: z.uuid().nullable(),
            citations,
          })
          .strict(),
      )
      .max(summaryResearchLimits.people),
    claims: z
      .array(
        z
          .object({
            key: targetKey,
            statement: z.string().min(3).max(500),
            personKeys: z.array(targetKey).max(20),
            citations,
          })
          .strict(),
      )
      .max(summaryResearchLimits.claims),
  })
  .strict();

function reportsCoverageGap(value: { coverage: string; gaps: string[] }) {
  return value.coverage !== "incomplete" || value.gaps.length > 0;
}

const gapMessage = { message: "Incomplete extraction requires an explicit gap." };
export const summaryResearchTargetsV1Schema = researchInventory.refine(
  reportsCoverageGap,
  gapMessage,
);

const researchClaim = researchInventory.shape.claims.element
  .extend({
    needsClarification: z.string().min(1).max(500).optional(),
    speakerIds: z.array(z.uuid()).max(10).optional(),
    speakersByCitation: z
      .array(z.strictObject({ personId: z.uuid(), name: z.string().max(200) }).nullable())
      .max(10)
      .optional(),
    entitySubjects: z.array(z.string().min(1).max(200)).max(20).optional(),
  })
  .refine(
    (row) => !row.speakersByCitation || row.speakersByCitation.length === row.citations.length,
    { message: "Speaker entries must correspond one-to-one with citations." },
  );

export const summaryResearchTargetsSchema = researchInventory
  .extend({
    version: z.enum(["summary-research-v1", "summary-research-v2"]),
    claims: z.array(researchClaim).max(summaryResearchLimits.claims),
  })
  .refine(reportsCoverageGap, gapMessage)
  .refine(
    (value) =>
      value.version !== "summary-research-v1" ||
      value.claims.every(
        (row) =>
          !(
            "needsClarification" in row ||
            "entitySubjects" in row ||
            "speakerIds" in row ||
            "speakersByCitation" in row
          ),
      ),
    { message: "Historical claims do not contain separate attribution or subject metadata." },
  );
export type SummaryResearchTargets = z.infer<typeof summaryResearchTargetsSchema>;

export const summaryResearchTargetStatusSchema = z.enum([
  "pending",
  "admitted",
  "unresolved",
  "no-checkable-claims",
  "blocked",
  "obsolete",
  "incomplete",
  "complete",
  "historical",
]);

/** Authorized UI projection excludes frozen commands and provider/spend policy. */
export const summaryResearchStatusSchema = z
  .object({
    summaryId: z.uuid(),
    manifest: summaryResearchTargetsSchema.nullable(),
    targets: z.array(
      z
        .object({
          key: z.string(),
          kind: z.enum(["person", "claim", "assignment", "coverage"]),
          status: summaryResearchTargetStatusSchema,
          targetKeys: z.array(z.string()),
          personIds: z.array(z.uuid()),
          runId: z.uuid().nullable(),
          reason: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict();

export type SummaryResearchStatus = z.infer<typeof summaryResearchStatusSchema>;
