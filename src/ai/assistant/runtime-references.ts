import type { AssistantSource } from "../../contracts/assistant";
import { WorkspaceError } from "../../contracts/workspace";

type ReferenceScope = {
  workspaceId: string;
  threadId: string;
  turnId: string;
};

export function canReserveArtifactSave(input: {
  version: string;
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
    input.version === "assistant-skills-v7" &&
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
    refs.map((ref) =>
      storage.get<{
        workspaceId: string;
        threadId: string;
        turnId: string;
        source: AssistantSource;
      }>(key(scope, ref, "source")),
    ),
  );

  if (
    records.some(
      (record) =>
        !record ||
        record.workspaceId !== scope.workspaceId ||
        record.threadId !== scope.threadId ||
        record.turnId !== scope.turnId,
    )
  ) {
    throw new WorkspaceError("invalid_cursor", "Source reference is unknown or out of scope.");
  }

  return records.map((record) => record!.source);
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

  const record = await storage.get<{
    workspaceId: string;
    threadId: string;
    turnId: string;
    filter: string;
    cursor: string;
  }>(key(scope, id, "cursor"));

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
