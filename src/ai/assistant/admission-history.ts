import type { AssistantHistory, AssistantSendReceipt } from "../../contracts/assistant";

export async function readAssistantAdmissionHistory({
  readAdmission,
  readHistory,
}: {
  readAdmission: () => Promise<{
    pending: AssistantSendReceipt | null;
    rejectedRevision: string | null;
  } | null>;
  readHistory: (rejectedAdmissionId?: string) => Promise<AssistantHistory>;
}): Promise<AssistantHistory> {
  // Clearing local acceptance requires a committed SQL export. Observing the DO
  // first ensures a concurrent export cannot disappear from both projections.
  const admission = await readAdmission();

  const pending = admission?.pending ?? null;

  // Only the authorized SQL reader can establish absence across pagination.
  const saved = await readHistory(pending?.projection === "rejected" ? pending.id : undefined);

  const history = {
    ...saved,
    rejectedAdmissionsRevision: admission?.rejectedRevision ?? null,
  };

  if (
    !pending ||
    (history.latestAcceptanceSequence ?? 0) > pending.acceptanceSequence ||
    (pending.status === "failed" &&
      history.latestTurn?.id !== pending.id &&
      (history.latestAcceptanceSequence ?? 0) >= pending.acceptanceSequence) ||
    (history.latestTurn?.id === pending.id &&
      !["queued", "running"].includes(history.latestTurn.status))
  ) {
    return history;
  }

  return {
    ...history,
    messages:
      pending.status === "failed" ||
      history.messages.some((message) => message.id === pending.userMessage.id)
        ? history.messages
        : [...history.messages, pending.userMessage],
    activeTurn: ["queued", "running"].includes(pending.status) ? pending : null,
    latestTurn: pending,
    latestAcceptanceSequence: pending.acceptanceSequence,
  };
}
