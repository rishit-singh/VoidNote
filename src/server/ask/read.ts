import "server-only";

import { readAssistantAdmissionHistory } from "@/ai/assistant/admission-history";
import { type Principal, WorkspaceError } from "@/contracts/workspace";
import assistant from "@/db/assistant";
import { withDatabase } from "@/db/client";
import { createConversationSummaryRepository } from "@/db/conversation-summaries";

import { assistantAgent, assistantPolicy, nativeAssistantAdmissionEnabled } from "./runtime";

type Scope = { principal: Principal; workspaceId: string };

type ThreadScope = Scope & { threadId: string };

export type HistoryInput = ThreadScope & { cursor?: string | undefined; limit: number };

async function history({ principal, ...input }: HistoryInput) {
  // DO admission must precede SQL: an export between these reads is then
  // represented by at least one snapshot and merged by stable identity.
  return readAssistantAdmissionHistory({
    readAdmission: () =>
      input.cursor || !nativeAssistantAdmissionEnabled()
        ? Promise.resolve(null)
        : assistantAgent(input).admissionSnapshot({ ...input, actorId: principal.id }),
    readHistory: (rejectedAdmissionId) =>
      withDatabase((db) =>
        assistant
          .create(db)
          .read.history(
            principal,
            input.workspaceId,
            input.threadId,
            input.cursor,
            input.limit,
            rejectedAdmissionId,
          ),
      ),
  });
}

async function rejectedAdmissions({
  principal,
  ...input
}: ThreadScope & { cursor?: string | undefined; limit: number; revision?: string | undefined }) {
  if (!nativeAssistantAdmissionEnabled()) {
    await withDatabase((db) =>
      assistant.create(db).authorizeThread(principal, input.workspaceId, input.threadId),
    );

    return { items: [], nextCursor: null };
  }

  return assistantAgent(input).rejectedAdmissions({
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    limit: input.limit,
    ...(input.cursor ? { cursor: input.cursor } : {}),
    actorId: principal.id,
  });
}

async function availability({ principal, workspaceId }: Scope) {
  const policy = assistantPolicy();

  await withDatabase((db) => assistant.create(db).listThreads(principal, workspaceId));

  return {
    enabled: !!policy,
    reason: policy ? null : "Assistant inference needs an enabled, configured model.",
  };
}

function threads({
  principal,
  workspaceId,
  noteId,
}: Scope & { noteId?: string | null | undefined }) {
  return withDatabase((db) => assistant.create(db).listThreads(principal, workspaceId, noteId));
}

function outputMessage({
  principal,
  workspaceId,
  threadId,
  turnId,
}: ThreadScope & { turnId: string }) {
  return withDatabase((db) =>
    assistant.create(db).outputMessage(principal, workspaceId, threadId, turnId),
  );
}

function conversationSummary({ principal, workspaceId, threadId }: ThreadScope) {
  return withDatabase((db) =>
    createConversationSummaryRepository(db).latest(principal, workspaceId, threadId),
  );
}

function artifacts({
  principal,
  workspaceId,
  noteId,
}: Scope & { noteId?: string | null | undefined }) {
  return withDatabase((db) => assistant.create(db).listArtifacts(principal, workspaceId, noteId));
}

async function artifact({ principal, workspaceId, id }: Scope & { id: string }) {
  const result = await withDatabase((db) =>
    assistant.create(db).getArtifact(principal, workspaceId, id),
  );

  if (!result) {
    throw new WorkspaceError("not_found", "Artifact not found.");
  }

  return result;
}

const read = {
  history,
  rejectedAdmissions,
  availability,
  threads,
  outputMessage,
  conversationSummary,
  artifacts,
  artifact,
};

export default read;
