import { and, desc, eq, getTableColumns, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";

import {
  type AssistantHistory,
  assistantHistoryInputSchema,
  type AssistantMessage,
} from "../../contracts/assistant";
import { idSchema, type Principal, WorkspaceError } from "../../contracts/workspace";
import { assistantMessages, assistantThreads, assistantTurns } from "../assistant-schema";
import type { Database } from "../repository";
import { authorize, publicMessage, publicThread, publicTurn, requireThread } from "./shared";

const cursorSchema = z.object({
  v: z.literal(1),
  workspaceId: idSchema,
  actorId: idSchema,
  threadId: idSchema,
  before: z.number().int().positive(),
});

const turnFields = {
  id: assistantTurns.id,
  threadId: assistantTurns.threadId,
  status: assistantTurns.status,
  error: assistantTurns.error,
  createdAt: assistantTurns.createdAt,
  updatedAt: assistantTurns.updatedAt,
};

export default function createHistoryOperations(db: Database) {
  return {
    async context(
      this: void,
      workspaceId: string,
      threadId: string,
      limit = 30,
      beforeSequence?: number,
    ): Promise<AssistantMessage[]> {
      idSchema.parse(workspaceId);
      idSchema.parse(threadId);
      z.number().int().min(1).max(50).parse(limit);
      z.number().int().positive().optional().parse(beforeSequence);

      return db.transaction(async (tx) => {
        const [candidate] = await tx
          .select({ actorId: assistantThreads.actorId })
          .from(assistantThreads)
          .where(
            and(eq(assistantThreads.workspaceId, workspaceId), eq(assistantThreads.id, threadId)),
          )
          .limit(1);

        if (!candidate) {
          throw new WorkspaceError("not_found", "Conversation not found");
        }

        const principal: Principal = { id: candidate.actorId, email: null };

        await authorize(tx, principal, workspaceId);
        await requireThread(tx, principal, workspaceId, threadId);

        // Lifecycle fences remain held; publication does not lock this snapshot.
        const rows = await tx
          .select()
          .from(assistantMessages)
          .where(
            and(
              eq(assistantMessages.workspaceId, workspaceId),
              eq(assistantMessages.threadId, threadId),
              beforeSequence === undefined
                ? undefined
                : lt(assistantMessages.sequence, beforeSequence),
            ),
          )
          .orderBy(desc(assistantMessages.sequence))
          .limit(limit);

        return rows.map(publicMessage).reverse();
      });
    },

    async history(
      this: void,
      principal: Principal,
      workspaceId: string,
      threadId: string,
      cursor?: string,
      limit = 30,
      rejectedAdmissionId?: string,
    ): Promise<AssistantHistory> {
      assistantHistoryInputSchema.parse({ workspaceId, threadId, cursor, limit });

      if (rejectedAdmissionId !== undefined) {
        idSchema.parse(rejectedAdmissionId);
      }

      let before: number | undefined;

      if (cursor !== undefined) {
        try {
          const decoded = cursorSchema.parse(
            JSON.parse(atob(cursor.replaceAll("-", "+").replaceAll("_", "/"))) as unknown,
          );

          if (
            decoded.workspaceId !== workspaceId ||
            decoded.actorId !== principal.id ||
            decoded.threadId !== threadId
          ) {
            throw new Error("Cursor scope changed");
          }

          before = decoded.before;
        } catch {
          throw new WorkspaceError("invalid_cursor", "Invalid conversation cursor");
        }
      }

      return db.transaction(async (tx) => {
        await authorize(tx, principal, workspaceId);
        await requireThread(tx, principal, workspaceId, threadId);

        const page = tx.$with("history_page").as(
          tx
            .select({ message: getTableColumns(assistantMessages) })
            .from(assistantMessages)
            .where(
              and(
                eq(assistantMessages.workspaceId, workspaceId),
                eq(assistantMessages.threadId, threadId),
                before === undefined ? undefined : lt(assistantMessages.sequence, before),
              ),
            )
            .orderBy(desc(assistantMessages.sequence))
            .limit(limit + 1),
        );

        const active = tx.$with("history_active").as(
          tx
            .select({ turn: turnFields })
            .from(assistantTurns)
            .where(
              and(
                eq(assistantTurns.workspaceId, workspaceId),
                eq(assistantTurns.threadId, threadId),
                inArray(assistantTurns.status, ["queued", "running"]),
              ),
            )
            .limit(1),
        );

        const latest = tx.$with("history_latest").as(
          tx
            .select({
              turn: turnFields,
              sequence: assistantMessages.sequence,
            })
            .from(assistantMessages)
            .innerJoin(
              assistantTurns,
              and(
                eq(assistantTurns.workspaceId, workspaceId),
                eq(assistantTurns.id, assistantMessages.turnId),
              ),
            )
            .where(
              and(
                eq(assistantMessages.workspaceId, workspaceId),
                eq(assistantMessages.threadId, threadId),
                eq(assistantMessages.role, "user"),
              ),
            )
            .orderBy(desc(assistantMessages.sequence))
            .limit(1),
        );

        // One MVCC statement: at most limit+1 rows, singleton metadata, no JSON
        // aggregation. The full-thread replay probe is independent of the page.
        const rows = await tx
          .with(page, active, latest)
          .select({
            thread: assistantThreads,
            message: page.message,
            active: active.turn,
            latest: latest.turn,
            latestAcceptanceSequence: latest.sequence,
            replayed:
              rejectedAdmissionId === undefined
                ? sql<boolean>`false`
                : sql<boolean>`exists (
                  select 1 from ${assistantMessages}
                  where ${assistantMessages.workspaceId} = ${workspaceId}
                    and ${assistantMessages.threadId} = ${threadId}
                    and ${assistantMessages.turnId} = ${rejectedAdmissionId}
                    and ${assistantMessages.role} = 'user'
                )`,
          })
          .from(assistantThreads)
          .leftJoin(page, sql`true`)
          .leftJoin(active, sql`true`)
          .leftJoin(latest, sql`true`)
          .where(
            and(
              eq(assistantThreads.workspaceId, workspaceId),
              eq(assistantThreads.id, threadId),
              eq(assistantThreads.actorId, principal.id),
            ),
          )
          .orderBy(desc(page.message.sequence));

        const snapshot = rows[0];

        if (!snapshot) {
          throw new WorkspaceError("not_found", "Conversation not found");
        }

        const messages = rows.flatMap((row) => (row.message ? [row.message] : []));

        const selected = messages.slice(0, limit);

        const oldest = selected.at(-1);

        return {
          thread: publicThread(snapshot.thread),
          messages: selected.reverse().map(publicMessage),
          activeTurn: snapshot.active ? publicTurn(snapshot.active) : null,
          latestTurn: snapshot.latest ? publicTurn(snapshot.latest) : null,
          latestAcceptanceSequence: snapshot.latestAcceptanceSequence ?? 0,
          ...(rejectedAdmissionId !== undefined && !snapshot.replayed
            ? { latestRejectedAdmissionId: rejectedAdmissionId }
            : {}),
          nextCursor:
            messages.length > limit && oldest
              ? btoa(
                  JSON.stringify({
                    v: 1,
                    workspaceId,
                    actorId: principal.id,
                    threadId,
                    before: oldest.sequence,
                  }),
                )
                  .replaceAll("+", "-")
                  .replaceAll("/", "_")
                  .replace(/=+$/, "")
              : null,
        };
      });
    },
  };
}
