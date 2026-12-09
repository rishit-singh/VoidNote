import type { ThinkWorkflowStep } from "@cloudflare/think/workflows";
import { ThinkWorkflow } from "@cloudflare/think/workflows";
import type { AgentWorkflowEvent, DefaultProgress } from "agents/workflows";
import { NonRetryableError } from "cloudflare:workflows";

import { withTraceContext } from "../../telemetry/context";
import { reportDiagnostic } from "../../telemetry/diagnostics";
import { summaryTrace } from "../../telemetry/summary";
import { summaryPolicySchema } from "../runtime";
import type { SummaryAgent, SummaryEnvironment } from "./agent";
import type { SummaryWorkflowParams } from "./dispatch";
import { summaryAgentName, summaryExecutionName, summaryWorkflowParamsSchema } from "./dispatch";
import { summaryPublicationFailureMessage } from "./failure";
import { summaryModelOutputSchema, SummaryOutputValidationError } from "./output";
import { capturePreparation, PreparationRejected } from "./preparation";
import {
  failSummary,
  getSummaryExecution,
  loadSummaryPrompt,
  prepareSummaryContext,
  publishSummary,
} from "./service";

export class SummaryWorkflow extends ThinkWorkflow<
  SummaryAgent,
  SummaryWorkflowParams,
  DefaultProgress,
  SummaryEnvironment
> {
  override async run(event: AgentWorkflowEvent<SummaryWorkflowParams>, step: ThinkWorkflowStep) {
    const params = summaryWorkflowParamsSchema.parse(event.payload);

    return withTraceContext(params.traceContext, () =>
      summaryTrace(this.env, { ...params, workflowId: event.instanceId }, "workflow.run", () =>
        this.#run(event, step),
      ),
    );
  }

  async #run(event: AgentWorkflowEvent<SummaryWorkflowParams>, step: ThinkWorkflowStep) {
    const params = summaryWorkflowParamsSchema.parse(event.payload);
    const { workspaceId, jobId } = params;
    if (event.instanceId !== summaryExecutionName(params)) {
      throw new Error("Summary Workflow identity does not match the job.");
    }

    let stage = "load-policy";
    try {
      const policy = await step.do("load-policy", () =>
        capturePreparation(async () => {
          const execution = await getSummaryExecution(this.env, workspaceId, jobId);

          return summaryPolicySchema.parse(execution.policy);
        }),
      );
      if ("terminal" in policy) {
        throw new PreparationRejected(policy);
      }

      const scope = { ...params, workflowId: event.instanceId };
      stage = "prepare-context";
      const reference = await step.do("prepare-context", () =>
        capturePreparation(() =>
          summaryTrace(this.env, scope, "workflow.prepare", () =>
            prepareSummaryContext(this.env, workspaceId, jobId),
          ),
        ),
      );
      if ("terminal" in reference) {
        throw new PreparationRejected(reference);
      }

      stage = "load-prompt";
      const prompt = await step.do("load-prompt", () =>
        capturePreparation(() => loadSummaryPrompt(this.env, workspaceId, jobId, reference)),
      );
      if (typeof prompt !== "string") {
        throw new PreparationRejected(prompt);
      }

      stage = "summarize";
      const analysis = await summaryTrace(this.env, scope, "workflow.generate", () =>
        step.prompt("summarize", {
          prompt,
          output: summaryModelOutputSchema(policy.promptVersion),
          timeout: `${Math.ceil(policy.promptTimeoutMs / 1000)} seconds`,
          cancelOnTimeout: true,
        }),
      );
      stage = "publish-summary";
      const result = await step.do("publish-summary", async () => {
        const summary = await summaryTrace(
          this.env,
          { ...scope, snapshotId: reference.snapshotId },
          "workflow.publish",
          () => publishSummary(this.env, workspaceId, jobId, reference, analysis),
        ).catch((error: unknown) => {
          // Trace the typed rejection before Workflow serializes the permanent failure.
          if (error instanceof SummaryOutputValidationError) {
            throw new NonRetryableError(error.message);
          }

          throw error;
        });

        return summary
          ? { status: "succeeded" as const, summaryId: summary.id }
          : { status: "superseded" as const, summaryId: null };
      });
      stage = "report-complete";
      await summaryTrace(
        this.env,
        {
          ...scope,
          snapshotId: reference.snapshotId,
          ...(result.summaryId ? { resultId: result.summaryId } : {}),
        },
        "workflow.complete",
        () => step.reportComplete(result),
      );

      return result;
    } catch (error) {
      const rejection = error instanceof PreparationRejected ? error.result : undefined;
      reportDiagnostic({
        operation: "summary.workflow",
        outcome: "failed",
        error,
        scope: { workspaceId, jobId },
        details: {
          stage,
          reason: rejection?.reason,
          measured: rejection?.measured,
          limit: rejection?.limit,
        },
      });
      let status: "superseded" | "blocked" | "failed" = rejection?.status ?? "failed";
      let message = rejection
        ? `Summary stopped at ${stage}: ${rejection.message}`
        : `Summary workflow failed at ${stage}.`;
      if (stage === "summarize" || stage === "publish-summary") {
        const publicationFailure = summaryPublicationFailureMessage(error);
        message =
          publicationFailure ??
          "Summary generation failed or was interrupted. No automatic model retry was issued.";
        // Completed inference may still fail application evidence validation.
        // Do not replace that known rejection with a provider diagnosis.
        if (!publicationFailure && stage === "summarize") {
          const outcome = await step.do("resolve-submission-failure", async () => {
            const agent = this.env.SUMMARY_AGENT.get(
              this.env.SUMMARY_AGENT.idFromName(summaryAgentName(params)),
            );
            const failure = await agent.summaryFailureOutcome(
              error instanceof Error ? error.message : error,
            );

            return { status: failure.status, message: failure.message };
          });
          status = outcome.status;
          message = outcome.message;
        }
      }

      // If these database retries exhaust, scheduled reconciliation observes
      // the terminal Workflow and repairs the active job without new inference.
      await step.do("record-failure", () =>
        summaryTrace(this.env, { ...params, workflowId: event.instanceId }, "workflow.fail", () =>
          failSummary(this.env, workspaceId, jobId, status, message),
        ),
      );
      throw new Error(message);
    }
  }
}
