import { z } from "zod";

import { citationSchema } from "./evidence";

const targetKey = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const citations = z.array(citationSchema).min(1).max(10);
export const summaryResearchLimits = { people: 100, claims: 200, gaps: 20 } as const;

/** Extraction is separate from the compressed, historically frozen Summary DTO. */
export const summaryResearchTargetsSchema = z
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
  .strict()
  .refine((value) => value.coverage !== "incomplete" || value.gaps.length > 0, {
    message: "Incomplete extraction requires an explicit gap.",
  });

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
