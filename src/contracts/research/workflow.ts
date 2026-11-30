import { z } from "zod";

import type { ResearchRunPolicy } from "../../config/research-runs";
import type { ResearchAgentScope } from "./agent";
import { evidenceLookupInputSchema, evidenceReadInputSchema } from "./agent";
import { researchRunFindingSchema } from "./runs";

const researchWorkflowFindingSchema = researchRunFindingSchema
  .omit({ id: true, question: true })
  .extend({
    outcome: z.enum(["supported", "conflicting", "insufficient-evidence"]),
  });

export const researchWorkflowCandidateSchema = z
  .object({
    answer: z.string().trim().min(1).max(12_000),
    quality: z.enum(["answered", "partial", "conflicting", "insufficient-evidence"]),
    findings: z
      .array(researchWorkflowFindingSchema)
      .max(12)
      .describe(
        "Required: exactly one finding per admitted question, with its questionId and exact snapshot citations. Prose in answer does not replace findings.",
      ),
    gaps: z
      .array(z.string().trim().min(1).max(500))
      .max(12)
      .describe("Required: unresolved evidence gaps; use an empty array only when none remain."),
    stopReason: z
      .enum(["evidence-sufficient", "insufficient-evidence", "limit-reached"])
      .describe("Required: why research ended."),
  })
  .strict();

export const researchWorkflowPublicationResultSchema = z.discriminatedUnion("published", [
  z.object({ published: z.literal(true) }).strict(),
  z
    .object({
      published: z.literal(false),
      feedback: z.string().max(1000).optional(),
    })
    .strict(),
]);

export type ResearchWorkflowCandidate = z.infer<typeof researchWorkflowCandidateSchema>;

export const researchWorkflowReadInputSchema = z
  .object({
    reads: z.array(evidenceReadInputSchema).min(1).max(6),
  })
  .strict();

export const researchWorkflowLookupInputSchema = evidenceLookupInputSchema;

export const researchWorkflowSearchInputSchema = z
  .object({
    queries: z.array(z.string().trim().min(3).max(500)).min(1).max(4),
  })
  .strict();

export const researchWorkflowRetrieveInputSchema = z
  .object({
    urls: z.array(z.url().max(2048)).min(1).max(6),
  })
  .strict();

export const researchWorkflowFindingBatchInputSchema = z
  .object({
    findings: z.array(researchWorkflowFindingSchema).max(12),
    gaps: z.array(z.string().trim().min(1).max(500)).max(12),
  })
  .strict();

export type ResearchWorkflowReadInput = z.infer<typeof researchWorkflowReadInputSchema>;
export type ResearchWorkflowSearchInput = z.infer<typeof researchWorkflowSearchInputSchema>;
export type ResearchWorkflowRetrieveInput = z.infer<typeof researchWorkflowRetrieveInputSchema>;
export type ResearchWorkflowFindingBatchInput = z.infer<
  typeof researchWorkflowFindingBatchInputSchema
>;

export function researchWorkflowCandidateFeedback(
  scope: Pick<ResearchAgentScope, "questions">,
  candidate: ResearchWorkflowCandidate,
  investigatorPromptVersion?: ResearchRunPolicy["investigatorPromptVersion"],
): string[] {
  const required = new Set(scope.questions.map(({ id }) => id));

  const seen = new Set<string>();

  const feedback: string[] = [];

  for (const finding of candidate.findings) {
    if (!required.has(finding.questionId)) {
      feedback.push(`Finding questionId ${finding.questionId} is not an admitted question.`);
    } else if (seen.has(finding.questionId)) {
      feedback.push(`Question ${finding.questionId} has more than one finding.`);
    }

    seen.add(finding.questionId);

    if (
      investigatorPromptVersion === "fact-check-v1" &&
      finding.outcome === "supported" &&
      (!finding.statement?.trim() || finding.citations.length === 0)
    ) {
      feedback.push(
        `Supported finding ${finding.questionId} requires a nonblank statement and at least one citation.`,
      );
    }
  }

  for (const question of scope.questions) {
    if (!seen.has(question.id)) {
      feedback.push(`Missing a finding for admitted question ${question.id}: ${question.question}`);
    }
  }

  return feedback;
}
