import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

import { withTraceContext } from "../../telemetry/context";
import { executionTrace } from "../../telemetry/execution";
import { runConversationSummary } from "./execution";
import {
  conversationSummaryKeySchema,
  conversationSummaryWorkflowId,
  type ConversationSummaryWorkflowParams,
} from "./identity";
import type { ConversationSummaryRuntime } from "./ports";
import { type ConversationSummaryEnvironment, createConversationSummaryRuntime } from "./runtime";

/** Uses the established single-request Workflow pattern rather than a chat DO:
 * no tools, native client submission, model retries, or auto-memory policies. */
export class ConversationSummaryWorkflow extends WorkflowEntrypoint<
  ConversationSummaryEnvironment,
  ConversationSummaryWorkflowParams
> {
  protected createRuntime(): ConversationSummaryRuntime {
    return createConversationSummaryRuntime(this.env);
  }

  override async run(event: WorkflowEvent<ConversationSummaryWorkflowParams>, step: WorkflowStep) {
    const { traceContext, ...identity } = event.payload;

    const key = conversationSummaryKeySchema.parse(identity);

    if (event.instanceId !== conversationSummaryWorkflowId(key)) {
      throw new Error("Conversation summary Workflow identity mismatch.");
    }

    return withTraceContext(traceContext, () =>
      executionTrace(this.env, key, "conversation_summary.workflow", () =>
        runConversationSummary(key, step, this.createRuntime()),
      ),
    );
  }
}
