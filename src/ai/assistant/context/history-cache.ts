import { z } from "zod";

import { type AssistantMessage, assistantMessageSchema } from "../../../contracts/assistant";
import { reportDiagnostic } from "../../../telemetry/diagnostics";

type ContextScope = {
  workspaceId: string;
  actorId: string;
  threadId: string;
};

const storageKey = "assistant-thread-context:v1";

// Keep the optional snapshot small. Oversized histories keep the authoritative
// reader; caching must never silently truncate conversation.
const maxSnapshotBytes = 120 * 1024;

const snapshotSchema = z.object({
  version: z.literal(1),
  workspaceId: z.uuid(),
  actorId: z.uuid(),
  threadId: z.uuid(),
  limit: z.number().int().min(1).max(100),
  throughMessageId: z.uuid().nullable(),
  messages: z.array(assistantMessageSchema).max(100),
});

/** Private historical context, not current evidence or an authorization cache.
 * DO storage supplies the memory cache and survives eviction. The SQL admission
 * tail is the freshness fence; no client receives this record through setState.
 */
export class AssistantThreadContext {
  #generation = 0;
  #storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  async read(
    scope: ContextScope,
    limit: number,
    throughMessageId: string | null,
  ): Promise<AssistantMessage[] | null> {
    try {
      const stored = await this.#storage.get<unknown>(storageKey);

      if (stored === undefined) {
        return null;
      }

      const snapshot = snapshotSchema.parse(stored);

      if (
        snapshot.workspaceId !== scope.workspaceId ||
        snapshot.actorId !== scope.actorId ||
        snapshot.threadId !== scope.threadId ||
        snapshot.limit !== limit ||
        snapshot.throughMessageId !== throughMessageId ||
        (snapshot.messages.at(-1)?.id ?? null) !== throughMessageId ||
        snapshot.messages.length > limit ||
        snapshot.messages.some((message) => message.threadId !== scope.threadId)
      ) {
        return null;
      }

      return snapshot.messages;
    } catch (error) {
      reportDiagnostic({
        operation: "assistant.context.cache",
        outcome: "deferred",
        error,
        scope,
        details: { stage: "read" },
      });

      return null;
    }
  }

  async load(
    scope: ContextScope,
    limit: number,
    readHistory: () => Promise<AssistantMessage[]>,
    excludeTurnId?: string,
  ): Promise<AssistantMessage[]> {
    const generation = ++this.#generation;

    let messages: AssistantMessage[];

    try {
      messages = (await readHistory()).filter((message) => message.turnId !== excludeTurnId);
    } catch (error) {
      await this.#invalidate(scope, generation);
      throw error;
    }

    if (generation === this.#generation) {
      try {
        const snapshot = snapshotSchema.parse({
          version: 1,
          ...scope,
          limit,
          throughMessageId: messages.at(-1)?.id ?? null,
          messages,
        });

        const bytes = new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;

        if (bytes > maxSnapshotBytes) {
          await this.#invalidate(scope, generation);
          reportDiagnostic({
            operation: "assistant.context.cache",
            outcome: "skipped",
            scope,
            details: {
              stage: "write",
              reason: "snapshot_too_large",
              measured: bytes,
              limit: maxSnapshotBytes,
            },
          });
        } else {
          // No await separates the generation fence from put. DO storage updates
          // its ordered write buffer synchronously, so an older SQL response
          // cannot enqueue a write after a newer generation has superseded it.
          await this.#storage.put(storageKey, snapshot);
        }
      } catch (error) {
        await this.#invalidate(scope, generation);
        reportDiagnostic({
          operation: "assistant.context.cache",
          outcome: "deferred",
          error,
          scope,
          details: { stage: "write" },
        });
      }
    }

    return messages;
  }

  async refresh(
    scope: ContextScope,
    limit: number,
    readHistory: () => Promise<AssistantMessage[]>,
  ): Promise<void> {
    try {
      await this.load(scope, limit, readHistory);
    } catch (error) {
      reportDiagnostic({
        operation: "assistant.context.cache",
        outcome: "deferred",
        error,
        scope,
        details: { stage: "refresh" },
      });
    }
  }

  async #invalidate(scope: ContextScope, generation: number): Promise<void> {
    if (generation !== this.#generation) {
      return;
    }

    try {
      await this.#storage.delete(storageKey);
    } catch (error) {
      reportDiagnostic({
        operation: "assistant.context.cache",
        outcome: "deferred",
        error,
        scope,
        details: { stage: "invalidate" },
      });
    }
  }
}
