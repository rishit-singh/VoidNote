import type { ThinkWorkflowStep } from "@cloudflare/think/workflows";
import { ThinkPromptValidationError, ThinkWorkflow } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent, DefaultProgress } from "agents/workflows";
import { NonRetryableError } from "cloudflare:workflows";
import type { z } from "zod";

import {
  RESEARCH_CONTEXT_CAPACITY_ERROR_CODE,
  researchRunPolicySchema,
} from "../../../config/research-runs";
import { researchAgentScopeSchema } from "../../../contracts/research/agent";
import type { ResearchAgentRunKey } from "../../../contracts/research/execution";
import {
  researchReferencedCandidateSchema,
  researchWorkflowCandidateFeedback,
  researchWorkflowCandidateSchema,
  researchWorkflowPublicationResultSchema,
} from "../../../contracts/research/workflow";
import { type TraceCarrier, withTraceContext } from "../../../telemetry/context";
import { reportDiagnostic } from "../../../telemetry/diagnostics";
import { executionTrace } from "../../../telemetry/execution";
import {
  researchWorkflowAssignmentPrompt,
  researchWorkflowCorrectionInstructions,
} from "./instructions";
import type { ResearchWorkflowAgent, ResearchWorkflowAgentEnvironment } from "./investigation";

const MAX_FEEDBACK_CHARACTERS = 1000;

type ResearchWorkflowParams = ResearchAgentRunKey & { traceContext?: TraceCarrier | null };

export class ResearchInvestigationWorkflow extends ThinkWorkflow<
  ResearchWorkflowAgent,
  ResearchWorkflowParams,
  DefaultProgress,
  ResearchWorkflowAgentEnvironment
> {
  override async run(event: AgentWorkflowEvent<ResearchWorkflowParams>, step: ThinkWorkflowStep) {
    return withTraceContext(event.payload.traceContext, () =>
      executionTrace(this.env, event.payload, "research.workflow.run", () =>
        this.#run(event, step),
      ),
    );
  }

  async #run(event: AgentWorkflowEvent<ResearchWorkflowParams>, step: ThinkWorkflowStep) {
    const key = { workspaceId: event.payload.workspaceId, runId: event.payload.runId };

    if (event.instanceId !== key.runId) {
      throw new Error("Research Workflow identity does not match the run.");
    }

    try {
      return await this.investigate(key, step);
    } catch (error) {
      // Preserve the dispatcher's bounded, application-owned context diagnosis.
      const errorMessage = error instanceof Error ? error.message : String(error);

      const reason =
        errorMessage.includes(RESEARCH_CONTEXT_CAPACITY_ERROR_CODE) ||
        errorMessage === "Research model context exceeds its pinned limit." ||
        errorMessage === "ThinkPromptError: Research model context exceeds its pinned limit."
          ? "context_limit"
          : "workflow_failed";

      // Only persistence is retried here, never inference or research tools.
      // The dispatch reconciler remains the fallback if this checkpoint fails.
      try {
        await step.do("acknowledge-research-failure", async () => {
          await this.agent.failResearchRun(key, reason);
          reportDiagnostic({
            operation: "research.workflow",
            outcome: "failed",
            error,
            scope: key,
            details: { stage: "workflow_terminal", reason },
          });
        });
      } catch (acknowledgementError) {
        reportDiagnostic({
          operation: "research.workflow",
          outcome: "deferred",
          error: acknowledgementError,
          scope: key,
          details: { stage: "failure_acknowledgement", reason: "dispatch_reconciliation_required" },
        });
      }

      throw error;
    }
  }

  private async investigate(key: ResearchAgentRunKey, step: ThinkWorkflowStep) {
    const execution = await step.do("prepare-research-run", async () => {
      const authorized = (await this.agent.prepareResearchRun(key)) as unknown;

      const executionSchema = researchRunPolicySchema;

      const scope = researchAgentScopeSchema;

      if (
        typeof authorized !== "object" ||
        authorized === null ||
        !("scope" in authorized) ||
        !("policy" in authorized)
      ) {
        throw new Error("Research Agent returned an invalid execution DTO.");
      }

      return {
        scope: scope.parse(authorized.scope),
        policy: executionSchema.parse(authorized.policy),
      };
    });

    const candidateSchema =
      execution.policy.investigatorPromptVersion === "fact-check-v2"
        ? researchReferencedCandidateSchema
        : researchWorkflowCandidateSchema;

    let candidate: z.infer<typeof candidateSchema> | undefined;

    let feedback = "";

    try {
      candidate = candidateSchema.parse(
        await step.prompt("investigate", {
          prompt: researchWorkflowAssignmentPrompt(execution.scope, execution.policy),
          output: candidateSchema,
          timeout: `${Math.ceil(execution.policy.deadlineMs / 1000)} seconds`,
          cancelOnTimeout: true,
        }),
      );
      feedback = researchWorkflowCandidateFeedback(
        execution.scope,
        candidate,
        execution.policy.investigatorPromptVersion,
      ).join("\n");
    } catch (error) {
      // Think's final tool uses a JSON Schema without a runtime validator.
      // Its completed submission may therefore contain incomplete arguments;
      // step.prompt validates them only after its durable wait event arrives.
      // Treat that specific failure as candidate repair, not another investigation.
      if (!(error instanceof ThinkPromptValidationError)) {
        throw error;
      }

      feedback =
        "The final tool arguments did not match the report schema. Return ALL five required fields: answer, quality, findings, gaps, stopReason. Findings must cover every admitted question and include all required citation fields. An answer/quality-only object is invalid.";
    }

    if (candidate && !feedback) {
      const initialCandidate = candidate;

      const publication = await step.do("publish-initial-candidate", async () => {
        const result = (await this.agent.publishResearchCandidate(initialCandidate)) as unknown;

        return researchWorkflowPublicationResultSchema.parse(result);
      });

      if (publication.published) {
        return { published: true };
      }

      feedback = publication.feedback ?? "The application rejected the report candidate.";
    }

    feedback = feedback.slice(0, MAX_FEEDBACK_CHARACTERS);
    await this.agent.setCorrectionMode();

    let corrected: unknown;

    try {
      corrected = await step.prompt("correct-candidate", {
        key: "correction-1",
        prompt: researchWorkflowCorrectionInstructions(
          execution.scope,
          execution.policy,
          feedback,
          execution.policy.investigatorPromptVersion === "fact-check-v2" && candidate
            ? {
                candidate,
                ...(await this.agent.correctionReferences(candidate)),
              }
            : { candidate: null, passages: [], missingRefs: [] },
        ),
        output: candidateSchema,
        timeout: `${Math.ceil(execution.policy.deadlineMs / 1000)} seconds`,
        cancelOnTimeout: true,
      });
    } catch (error) {
      if (error instanceof ThinkPromptValidationError) {
        throw new NonRetryableError(
          "The corrected report still does not match the required report schema.",
        );
      }

      throw error;
    }

    candidate = candidateSchema.parse(corrected);
    feedback = researchWorkflowCandidateFeedback(
      execution.scope,
      candidate,
      execution.policy.investigatorPromptVersion,
    ).join("\n");

    if (feedback) {
      throw new NonRetryableError(
        `The corrected report failed validation: ${feedback.slice(0, MAX_FEEDBACK_CHARACTERS)}`,
      );
    }

    const publication = await step.do("publish-corrected-candidate", async () => {
      const result = (await this.agent.publishResearchCandidate(candidate)) as unknown;

      return researchWorkflowPublicationResultSchema.parse(result);
    });

    if (!publication.published) {
      throw new NonRetryableError(
        `The corrected report was rejected: ${(publication.feedback ?? "application validation failed").slice(0, MAX_FEEDBACK_CHARACTERS)}`,
      );
    }

    return { published: true };
  }
}
