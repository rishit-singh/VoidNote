import { reportDiagnostic } from "../../telemetry/diagnostics";

type SummaryJobKey = { workspaceId: string; jobId: string };

export function summaryAgentName({ workspaceId, jobId }: SummaryJobKey): string {
  return `summary:${workspaceId}:${jobId}`;
}

export type SummaryNotificationBinding = {
  getByName(name: string): {
    startSummary(params: SummaryJobKey): Promise<string | null>;
    cancelSummary(params: SummaryJobKey): Promise<void>;
  };
};

// A hint follows a committed admission or cancellation. The scheduled outbox
// owns acknowledgement and recovery even when the RPC response is lost.
export async function notifySummaryRuntime(
  binding: SummaryNotificationBinding | undefined,
  params: SummaryJobKey,
  cancel = false,
) {
  try {
    if (!binding) {
      throw new Error("Summary Agent binding is unavailable.");
    }

    const agent = binding.getByName(summaryAgentName(params));
    if (cancel) {
      await agent.cancelSummary(params);
    } else {
      await agent.startSummary(params);
    }
  } catch (error) {
    reportDiagnostic({
      operation: "summary.runtime_notification",
      outcome: "deferred",
      error,
      scope: params,
      details: { stage: cancel ? "cancel" : "start" },
    });
  }
}
