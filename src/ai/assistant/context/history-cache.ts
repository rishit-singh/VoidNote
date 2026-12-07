import { z } from "zod";

import { type AssistantMessage, assistantMessageSchema } from "../../../contracts/assistant";
import type { AssistantPublication } from "../../../contracts/assistant/publication";
import { reportDiagnostic } from "../../../telemetry/diagnostics";
import { enrichOperation } from "../../../telemetry/operations";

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
  version: z.literal(2),
  workspaceId: z.uuid(),
  actorId: z.uuid(),
  threadId: z.uuid(),
  limit: z.number().int().min(1).max(100),
  throughMessageId: z.uuid().nullable(),
  throughSequence: z.number().int().nonnegative().nullable(),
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
    throughSequence?: number,
  ): Promise<AssistantMessage[] | null> {
    try {
      const stored = await this.#storage.get<unknown>(storageKey);

      if (stored === undefined) {
        enrichOperation({ "assistant.context.cache": "miss" });

        return null;
      }

      const parsed = snapshotSchema.safeParse(stored);

      // Older optional cache schemas require an authoritative refill.
      if (!parsed.success) {
        enrichOperation({ "assistant.context.cache": "schema_fallback" });

        return null;
      }

      const snapshot = parsed.data;

      if (
        snapshot.workspaceId !== scope.workspaceId ||
        snapshot.actorId !== scope.actorId ||
        snapshot.threadId !== scope.threadId ||
        snapshot.limit !== limit ||
        snapshot.throughMessageId !== throughMessageId ||
        (throughSequence !== undefined && snapshot.throughSequence !== throughSequence) ||
        (snapshot.messages.at(-1)?.id ?? null) !== throughMessageId ||
        snapshot.messages.length > limit ||
        snapshot.messages.some((message) => message.threadId !== scope.threadId)
      ) {
        enrichOperation({ "assistant.context.cache": "continuity_fallback" });

        return null;
      }

      enrichOperation({ "assistant.context.cache": "hit" });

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
    continuity?: { messageId: string | null; sequence: number },
  ): Promise<AssistantMessage[]> {
    const generation = ++this.#generation;

    let messages: AssistantMessage[];

    try {
      messages = (await readHistory()).filter((message) => message.turnId !== excludeTurnId);
    } catch (error) {
      await this.#invalidate(scope, generation);
      throw error;
    }

    const throughMessageId = messages.at(-1)?.id ?? null;

    if (continuity && throughMessageId !== continuity.messageId) {
      await this.#invalidate(scope, generation);
    } else {
      await this.#store(scope, limit, messages, continuity?.sequence ?? null, generation);
    }

    return messages;
  }

  async #store(
    scope: ContextScope,
    limit: number,
    messages: AssistantMessage[],
    throughSequence: number | null,
    generation: number,
  ): Promise<void> {
    if (generation === this.#generation) {
      try {
        const snapshot = snapshotSchema.parse({
          version: 2,
          ...scope,
          limit,
          throughMessageId: messages.at(-1)?.id ?? null,
          throughSequence,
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
  }

  /** Append only SQL-committed messages with a proven predecessor. A cache miss,
   * old schema or sequence gap uses the authorized reader instead.
   */
  async commit(
    scope: ContextScope,
    limit: number,
    publication: AssistantPublication,
    readHistory: () => Promise<AssistantMessage[]>,
  ): Promise<void> {
    const generation = ++this.#generation;

    const { userMessage, message } = publication;

    const contiguous =
      publication.workspaceId === scope.workspaceId &&
      publication.actorId === scope.actorId &&
      userMessage.threadId === scope.threadId &&
      message.threadId === scope.threadId &&
      userMessage.turnId === message.turnId &&
      userMessage.role === "user" &&
      message.role === "assistant" &&
      publication.acceptanceSequence === publication.predecessorSequence + 1 &&
      publication.sequence === publication.acceptanceSequence + 1;

    const previous =
      contiguous &&
      publication.predecessorSequence === 0 &&
      publication.predecessorMessageId === null
        ? []
        : contiguous
          ? await this.read(
              scope,
              limit,
              publication.predecessorMessageId,
              publication.predecessorSequence,
            )
          : null;

    // A newer context read/commit owns the cache after an async gap.
    if (generation !== this.#generation) {
      return;
    }

    enrichOperation({
      "assistant.context.cache": previous === null ? "publication_fallback" : "append",
    });

    if (previous === null) {
      await this.#invalidate(scope, generation);

      if (generation === this.#generation) {
        await this.refresh(scope, limit, readHistory);
      }

      return;
    }

    await this.#store(
      scope,
      limit,
      [...previous, userMessage, message].slice(-limit),
      publication.sequence,
      generation,
    );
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
