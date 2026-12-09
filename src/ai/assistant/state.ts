import type { AssistantPolicy } from "../../config/assistant";
import type {
  AssistantSendReceipt,
  AssistantSourceClosure,
  AssistantToolResult,
} from "../../contracts/assistant";
import type {
  AdmissionExportRejectionReason,
  AssistantRejectedAdmission,
} from "../../contracts/assistant/admission";
import type {
  AssistantMemoryMutation,
  AssistantProfileMutation,
} from "../../contracts/assistant/lineage";
import type { TraceCarrier } from "../../telemetry/context";
import type { AssistantCompletion, AssistantExecution } from "./services/ports";

export type StoredRejectedAdmission = AssistantRejectedAdmission & { actorId: string };

type PendingExport =
  | { kind: "complete"; completion: AssistantCompletion }
  | { kind: "fail"; status: "failed" | "interrupted"; error: string };

export type ActiveExecution = {
  turnId: string;
  traceContext?: TraceCarrier | null;
  principalId?: string;
  policy: AssistantPolicy;
  begun: boolean;
  requestId: string | null;
  modelRequestId: string | null;
  requestedSteps: number[];
  toolCalls: number;
  tools: AssistantToolResult[];
  /** Capacity closure owned by each read root; publication keeps the original roots. */
  dependencyClosures?: AssistantSourceClosure[];
  memoryMutations?: AssistantMemoryMutation[];
  profileMutations?: AssistantProfileMutation[];
  cancelled: boolean;
  pending: PendingExport | null;
  /** Present only for DO-first commands. Older SQL-admitted work keeps its reader. */
  admission?: {
    execution: AssistantExecution;
    receipt: AssistantSendReceipt;
    exported: boolean;
    rejection?: AdmissionExportRejectionReason;
  };
};

export type AssistantState = {
  version: 1;
  scope: { workspaceId: string; threadId: string } | null;
  active: ActiveExecution | null;
  rejected?: { actorId: string; receipt: AssistantSendReceipt } | null;
  rejectedRevision?: string;
};
