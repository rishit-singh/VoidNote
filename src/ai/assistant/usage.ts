import type { AssistantPolicy } from "../../config/assistant";

export type NativeAssistantModelRequest = {
  workspaceId: string;
  turnId: string;
  requestId: string;
  policy: AssistantPolicy;
  inputTokenBound: number;
};

// Completed receipts retain their historical keys. Claims share the queue so
// unknown outcomes are exported even when the provider never reports usage.
export const assistantUsagePrefix = "assistant-usage:";
export const assistantUsageClaimPrefix = `${assistantUsagePrefix}claim:`;
export const assistantUsageCursorKey = "assistant-usage-cursor";
export const assistantUsageBatchSize = 20;
export const assistantUsageRetrySeconds = 60;
