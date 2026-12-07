import "server-only";

import type { AssistantOutputScope, AssistantOutputThreadScope } from "@/contracts/assistant";
import type { Principal } from "@/contracts/workspace";
import assistant from "@/db/assistant";
import { withDatabase } from "@/db/client";
import { captureTraceContext } from "@/telemetry/context";
import { enrichOperation } from "@/telemetry/operations";

import {
  acceptAssistantTurn,
  assistantAgent,
  assistantPolicy,
  nativeAssistantAdmissionEnabled,
  notifyAssistantTurn,
} from "./runtime";

type Scope = { principal: Principal; workspaceId: string };

function open({
  principal,
  workspaceId,
  threadId,
  noteId,
}: Scope & { threadId: string; noteId: string | null }) {
  return withDatabase((db) =>
    assistant.create(db).openThread(principal, workspaceId, threadId, noteId),
  );
}

async function send({
  principal,
  ...input
}: Scope & {
  threadId: string;
  turnId: string;
  text: string;
  acceptance?: "durable-v1" | undefined;
}) {
  enrichOperation({ "voidnote.request.input": input });

  if (nativeAssistantAdmissionEnabled()) {
    return acceptAssistantTurn(principal, input);
  }

  const receipt = await withDatabase((db) =>
    assistant
      .create(db)
      .requestTurnReceipt(
        principal,
        input.workspaceId,
        input.threadId,
        input.turnId,
        input.text,
        assistantPolicy(),
        captureTraceContext(),
      ),
  );

  if (receipt.status === "queued") {
    notifyAssistantTurn(input.workspaceId, input.threadId, input.turnId);
  }

  return receipt;
}

async function cancel({
  principal,
  ...input
}: Scope & { turnId: string; threadId?: string | undefined }) {
  if (nativeAssistantAdmissionEnabled()) {
    const threadId =
      input.threadId ??
      (
        await withDatabase((db) =>
          assistant.create(db).getTurn(principal, input.workspaceId, input.turnId),
        )
      ).threadId;
    const native = await assistantAgent({ ...input, threadId }).cancelAcceptedTurn({
      ...input,
      threadId,
      actorId: principal.id,
    });

    if (native) {
      return native;
    }
  }

  const turn = await withDatabase((db) =>
    assistant.create(db).cancelTurn(principal, input.workspaceId, input.turnId),
  );

  if (turn.status === "cancelled") {
    notifyAssistantTurn(input.workspaceId, turn.threadId, turn.id, true);
  }

  return turn;
}

function outputLease({ principal, ...scope }: AssistantOutputScope & { principal: Principal }) {
  return assistantAgent(scope).createOutputLease({ ...scope, actorId: principal.id });
}

function threadOutputLease({
  principal,
  ...scope
}: AssistantOutputThreadScope & { principal: Principal }) {
  return assistantAgent(scope).createThreadOutputLease({ ...scope, actorId: principal.id });
}

const commands = { open, send, cancel, outputLease, threadOutputLease };

export default commands;
