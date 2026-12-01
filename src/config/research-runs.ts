import { z } from "zod";

import {
  readResearchPolicy,
  type ResearchPolicyEnvironment,
  researchPolicySchema,
} from "./research";

export const DEFAULT_RESEARCH_RUN_MAX_QUESTIONS = 4;
export const PROFILE_RESEARCH_MAX_QUESTIONS = 8;
export const RESEARCH_OPERATION_PAYLOAD_MAX_BYTES = 50_000;
// Reserve space for JSONB's textual separators within the database's 50 KB bound.
export const RESEARCH_PUBLICATION_PAYLOAD_MAX_BYTES = 45_000;
export const RESEARCH_CONTEXT_CAPACITY_ERROR_CODE = "RESEARCH_CONTEXT_CAPACITY_EXCEEDED";

export const researchRunPolicySchema = researchPolicySchema.extend({
  investigatorPromptVersion: z.enum(["fact-check-v1", "fact-check-v2"]).optional(),
  executionVersion: z
    .enum(["workflow-v1", "research-agent-v2", "research-workflow-v3"])
    .default("workflow-v1"),
  maxModelSteps: z.number().int().min(1).max(24).default(12),
  maxSearchCalls: z.number().int().min(0).max(8).default(4),
  maxToolCalls: z.number().int().min(1).max(48).default(24),
  reportVersion: z.literal("research-report-v1").default("research-report-v1"),
  maxQuestions: z.number().int().min(1).max(12).default(DEFAULT_RESEARCH_RUN_MAX_QUESTIONS),
  maxSources: z.number().int().min(1).max(6).default(6),
  maxEvidenceBytes: z.number().int().min(4000).max(64000).default(48000),
  maxSnapshotAgeDays: z.number().int().min(1).max(365).default(7),
  scrapeUnitBound: z.number().int().min(1).max(10).default(1),
});
export type ResearchRunPolicy = z.infer<typeof researchRunPolicySchema>;

export function pinResearchRunPolicy(
  policy: unknown,
  executionVersion?: ResearchRunPolicy["executionVersion"],
): ResearchRunPolicy {
  const parsed = researchRunPolicySchema.parse(policy);

  return executionVersion ? { ...parsed, executionVersion } : parsed;
}

export function readResearchRunPolicy(
  env: ResearchPolicyEnvironment & {
    RESEARCH_AGENT_ENABLED?: string;
    RESEARCH_INVESTIGATION_WORKFLOW?: unknown;
    RESEARCH_WORKFLOW_AGENT?: unknown;
    RESEARCH_RUN_WORKFLOW?: unknown;
    AI?: unknown;
    HYPERDRIVE?: unknown;
  },
  requireAgent = false,
): ResearchRunPolicy | null {
  const configured = readResearchPolicy(env);
  const agent = env.RESEARCH_AGENT_ENABLED === "true";
  const binding = agent
    ? env.RESEARCH_INVESTIGATION_WORKFLOW && env.RESEARCH_WORKFLOW_AGENT
    : env.RESEARCH_RUN_WORKFLOW;
  if (!configured || !binding || !env.AI || !env.HYPERDRIVE || (requireAgent && !agent)) {
    return null;
  }

  return agent
    ? pinResearchRunPolicy(
        { ...configured, investigatorPromptVersion: "fact-check-v2" },
        "research-workflow-v3",
      )
    : pinResearchRunPolicy(configured, "workflow-v1");
}
