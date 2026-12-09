import type { AssistantPolicy } from "../../../config/assistant";
import type {
  AssistantMessage,
  AssistantSendReceipt,
  AssistantSource,
  AssistantSourceClosure,
  AssistantThread,
  AssistantToolResult,
  AssistantTurn,
} from "../../../contracts/assistant";
import type { AssistantMemoryMutation } from "../../../contracts/assistant/lineage";
import type { AssistantProfileMutation } from "../../../contracts/assistant/lineage";
import type { ConversationSummary } from "../../../contracts/conversation-summaries";
import type { Principal } from "../../../contracts/workspace";
import type { TraceCarrier } from "../../../telemetry/context";
import type { ResearchCommandAcknowledgement } from "../context/history";
import type { AssistantToolName } from "../tools";

export type AssistantTurnInput = { workspaceId: string; turnId: string };

export type AssistantAdmissionInput = AssistantTurnInput & {
  threadId: string;
  text: string;
};

export type AssistantAdmission = {
  thread: AssistantThread;
  existing: AssistantSendReceipt | null;
  previousMessageId: string | null;
  acceptanceSequence: number;
  userMessageId: string;
};

export type AssistantExecution = {
  workspaceId: string;
  principal: Principal;
  thread: AssistantThread;
  turn: AssistantTurn;
  text: string;
  policy: AssistantPolicy;
  traceContext?: TraceCarrier | null;
};

export type AssistantCompletion = {
  text: string;
  tools: AssistantToolResult[];
  sources: AssistantSource[];
  memoryMutations?: AssistantMemoryMutation[];
  profileMutations?: AssistantProfileMutation[];
};

export type AssistantToolContext = AssistantTurnInput & {
  threadId: string;
  principal: Principal;
  toolCallId: string;
  operationId: string;
};

export type AssistantToolOutput = {
  summary: string;
  sources: AssistantSource[];
  data: unknown;
  /** Explicitly superseded/invalidated by this acknowledged operation. Applied
   * only to earlier evidence, so a revision may return the new source as well.
   */
  invalidatedSources?: Array<{ kind: AssistantSource["kind"]; id: string }>;
};

/** Each implementation opens/closes its database connection per operation.
 * Authorization and cancellation are rechecked by the service, including inside
 * mutation transactions. The agent's pinned principal is never sufficient alone.
 */
export interface AssistantServices {
  prepareAdmission?(
    principal: Principal,
    input: AssistantAdmissionInput,
  ): Promise<AssistantAdmission>;
  exportAdmission?(
    execution: AssistantExecution,
    receipt: AssistantSendReceipt,
  ): Promise<AssistantTurn>;
  authorizeThread?(principal: Principal, workspaceId: string, threadId: string): Promise<void>;
  execution(workspaceId: string, turnId: string): Promise<AssistantExecution>;
  outputThread(
    principal: Principal,
    workspaceId: string,
    threadId: string,
  ): Promise<{
    threadId: string;
    turn: Pick<AssistantTurn, "id" | "threadId" | "status"> | null;
  } | null>;
  beginTurn(workspaceId: string, turnId: string): Promise<boolean>;
  completeTurn(
    workspaceId: string,
    turnId: string,
    completion: AssistantCompletion,
  ): Promise<unknown>;
  /** Internal idempotent terminalizer: preserve terminal turns, tolerate missing
   * rows, and do not require source authorization after publication rejection.
   */
  failTurn(
    workspaceId: string,
    turnId: string,
    status: "failed" | "interrupted",
    error: string,
  ): Promise<unknown>;
  cancelTurn(workspaceId: string, turnId: string): Promise<unknown>;
  isCancelled(workspaceId: string, turnId: string): Promise<boolean>;
  /** Chronological authorized conversation context. Prior replies are historical
   * observations; their metadata does not establish current source evidence.
   */
  history(
    workspaceId: string,
    threadId: string,
    limit: number,
    beforeSequence?: number,
  ): Promise<AssistantMessage[]>;
  researchCommandAcknowledgements(
    principal: Principal,
    workspaceId: string,
    threadId: string,
    operationIds: string[],
  ): Promise<ResearchCommandAcknowledgement[]>;
  /** Fresh authorized derived context. Revalidate the saved message dependencies;
   * this is not a current profile read, a new saved message, or a memory write.
   */
  contextSummary?(workspaceId: string, threadId: string): Promise<ConversationSummary | null>;
  /** Read-side closure for v9 admission. Publication rechecks live authority. */
  readDependencies?(
    principal: Principal,
    workspaceId: string,
    sources: AssistantSource[],
  ): Promise<AssistantSourceClosure[]>;
  executeTool(
    name: AssistantToolName,
    input: unknown,
    context: AssistantToolContext,
  ): Promise<AssistantToolOutput>;
  /** Must atomically claim a NEW immutable request receipt or throw, even if
   * the same request ID already exists. An unknown outcome retains its hold.
   * An existing receipt never authorizes another provider request.
   */
  admitModelRequest(
    input: AssistantTurnInput & {
      requestId: string;
      policy: AssistantPolicy;
      inputTokenBound: number;
    },
  ): Promise<void>;
}
