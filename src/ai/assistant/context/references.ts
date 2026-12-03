import { z } from "zod";

import type { AssistantSource } from "../../../contracts/assistant";
import { assistantSourceSchema } from "../../../contracts/assistant";
import { WorkspaceError } from "../../../contracts/workspace";

type ReferenceScope = {
  workspaceId: string;
  threadId: string;
  turnId: string;
};

const sourceReferenceRecordSchema = z
  .object({
    workspaceId: z.uuid(),
    threadId: z.uuid(),
    turnId: z.uuid(),
    source: assistantSourceSchema,
  })
  .strict();

const transcriptCursorRecordSchema = z
  .object({
    workspaceId: z.uuid(),
    threadId: z.uuid(),
    turnId: z.uuid(),
    filter: z.string(),
    cursor: z.string(),
  })
  .strict();

export function canReserveArtifactSave(input: {
  sourceReferences: boolean;
  contextLimited: boolean;
  requestBytes: number;
  maxContextBytes: number;
  step: number;
  maxSteps: number;
  toolCalls: number;
  maxToolCalls: number;
  availableTools: string[];
}): boolean {
  return (
    input.sourceReferences &&
    input.contextLimited &&
    input.requestBytes <= input.maxContextBytes &&
    input.step < input.maxSteps - 1 &&
    input.toolCalls < input.maxToolCalls &&
    input.availableTools.includes("artifact_create")
  );
}

function key(scope: ReferenceScope, handle: string, kind: "source" | "cursor") {
  return `assistant-v7:${scope.turnId}:${kind}:${handle}`;
}

function handle() {
  return crypto.randomUUID().replaceAll("-", "");
}

export async function storeSourceReferences(
  storage: DurableObjectStorage,
  scope: ReferenceScope,
  sources: AssistantSource[],
) {
  const refs = await Promise.all(
    sources.map(async (source) => {
      const id = handle();

      await storage.put(key(scope, id, "source"), {
        workspaceId: scope.workspaceId,
        threadId: scope.threadId,
        turnId: scope.turnId,
        source,
      });

      return id;
    }),
  );

  return refs;
}

export async function resolveSourceReferences(
  storage: DurableObjectStorage,
  scope: ReferenceScope,
  refs: string[],
): Promise<AssistantSource[]> {
  const records = await Promise.all(
    refs.map((ref) => storage.get<unknown>(key(scope, ref, "source"))),
  );

  return records.map((stored) => {
    const record = sourceReferenceRecordSchema.safeParse(stored);

    if (
      !record.success ||
      record.data.workspaceId !== scope.workspaceId ||
      record.data.threadId !== scope.threadId ||
      record.data.turnId !== scope.turnId
    ) {
      throw new WorkspaceError(
        "invalid_cursor",
        "Source reference is unknown, malformed, or outside this turn. Use a source handle returned by a read in this turn.",
      );
    }

    return record.data.source;
  });
}

export async function storeTranscriptCursor(
  storage: DurableObjectStorage,
  scope: ReferenceScope,
  filter: string,
  cursor: string,
) {
  const id = handle();

  await storage.put(key(scope, id, "cursor"), {
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    turnId: scope.turnId,
    filter,
    cursor,
  });

  return id;
}

export async function resolveTranscriptCursor(
  storage: DurableObjectStorage,
  scope: ReferenceScope,
  id: string | undefined,
  filter: string,
) {
  if (!id) {
    return undefined;
  }

  const stored = await storage.get<unknown>(key(scope, id, "cursor"));

  const parsed = transcriptCursorRecordSchema.safeParse(stored);

  const record = parsed.success ? parsed.data : null;

  if (
    !record ||
    record.workspaceId !== scope.workspaceId ||
    record.threadId !== scope.threadId ||
    record.turnId !== scope.turnId ||
    record.filter !== filter
  ) {
    throw new WorkspaceError("invalid_cursor", "Transcript cursor is unknown or out of scope.");
  }

  return record.cursor;
}

export async function clearTurnReferences(storage: DurableObjectStorage, turnId: string) {
  const prefix = `assistant-v7:${turnId}:`;

  while (true) {
    const records = await storage.list({ prefix, limit: 1000 });

    if (!records.size) {
      return;
    }

    const keys = [...records.keys()];

    const deleted = await storage.delete(keys);

    if (deleted !== keys.length) {
      throw new Error("Could not clean all terminal assistant source references.");
    }
  }
}
