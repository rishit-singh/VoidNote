import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";

import type { AssistantExecution } from "../../ai/assistant";
import {
  type AssistantSendReceipt,
  assistantSendReceiptSchema,
  type AssistantThread,
  type AssistantTurn,
  sendAssistantTurnSchema,
} from "../../contracts/assistant";
import { AdmissionExportRejectedError } from "../../contracts/assistant/admission";
import { idSchema, type Principal, WorkspaceError } from "../../contracts/workspace";
import { captureTraceContext, type TraceCarrier, withTraceContext } from "../../telemetry/context";
import { assistantMessages, assistantThreads, assistantTurns } from "../assistant-schema";
import type { Database } from "../repository";
import {
  authorize,
  deterministicId,
  fingerprint,
  publicMessage,
  publicThread,
  publicTurn,
  requireThread,
  type Transaction,
  turnScope,
} from "./shared";

const policySchema = z
  .json()
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 32_768,
    "Assistant policy exceeds its persisted byte bound",
  );

type AdmissionInput = {
  workspaceId: string;
  threadId: string;
  turnId: string;
  text: string;
};

export async function latestMessage(
  tx: Transaction,
  workspaceId: string,
  threadId: string,
  before?: number,
) {
  const [last] = await tx
    .select({ id: assistantMessages.id, sequence: assistantMessages.sequence })
    .from(assistantMessages)
    .where(
      and(
        eq(assistantMessages.workspaceId, workspaceId),
        eq(assistantMessages.threadId, threadId),
        before === undefined ? undefined : lt(assistantMessages.sequence, before),
      ),
    )
    .orderBy(desc(assistantMessages.sequence))
    .limit(1);

  return last;
}

async function existingAdmission(
  tx: Transaction,
  principal: Principal,
  input: AdmissionInput,
  hash: string,
) {
  const { workspaceId, threadId, turnId } = input;

  const [turn] = await tx
    .select()
    .from(assistantTurns)
    .where(turnScope(workspaceId, turnId))
    .limit(1);

  if (!turn) {
    return null;
  }

  if (turn.actorId !== principal.id || turn.threadId !== threadId || turn.fingerprint !== hash) {
    throw new WorkspaceError("command_reused", "Turn ID was used for different inputs");
  }

  const [message] = await tx
    .select()
    .from(assistantMessages)
    .where(
      and(
        eq(assistantMessages.workspaceId, workspaceId),
        eq(assistantMessages.threadId, threadId),
        eq(assistantMessages.turnId, turnId),
        eq(assistantMessages.role, "user"),
      ),
    )
    .limit(1);

  if (!message) {
    throw new Error("Accepted assistant turn has no user message");
  }

  const predecessor = await latestMessage(tx, workspaceId, threadId, message.sequence);

  const receipt = assistantSendReceiptSchema.parse({
    ...publicTurn(turn),
    userMessage: publicMessage(message),
    acceptanceSequence: message.sequence,
    previousMessageId: predecessor?.id ?? null,
    replayed: true,
  });

  return { turn, receipt };
}

async function requireIdleThread(tx: Transaction, workspaceId: string, threadId: string) {
  const [pending] = await tx
    .select({ id: assistantTurns.id })
    .from(assistantTurns)
    .where(
      and(
        eq(assistantTurns.workspaceId, workspaceId),
        eq(assistantTurns.threadId, threadId),
        inArray(assistantTurns.status, ["queued", "running"]),
      ),
    )
    .limit(1);

  if (pending) {
    throw new WorkspaceError("conflict", "Wait for the active assistant turn");
  }
}

function immutableAdmission(receipt: AssistantSendReceipt) {
  return {
    id: receipt.id,
    threadId: receipt.threadId,
    // PostgreSQL/public DTOs normalize offsets to UTC. Compare instants so an
    // exact DO receipt with another valid offset remains replayable after export.
    createdAt: new Date(receipt.createdAt).toISOString(),
    userMessage: {
      ...receipt.userMessage,
      createdAt: new Date(receipt.userMessage.createdAt).toISOString(),
    },
    acceptanceSequence: receipt.acceptanceSequence,
    previousMessageId: receipt.previousMessageId,
  };
}

export function createAdmissionOperations(db: Database) {
  async function acceptTurn(
    principal: Principal,
    value: AdmissionInput,
    policy: unknown,
    traceContext?: TraceCarrier,
    pinned?: { receipt: AssistantSendReceipt; noteId: string | null },
  ): Promise<AssistantSendReceipt> {
    const input = sendAssistantTurnSchema.parse(value);

    const { workspaceId, threadId, turnId } = input;

    const hash = fingerprint({ actorId: principal.id, ...input });

    return db.transaction(async (tx) => {
      await authorize(tx, principal, workspaceId);
      const thread = await requireThread(tx, principal, workspaceId, threadId, true);

      if (pinned && thread.noteId !== pinned.noteId) {
        throw new WorkspaceError("command_reused", "Conversation scope changed");
      }

      const previous = await existingAdmission(tx, principal, input, hash);

      if (previous) {
        if (
          pinned &&
          (fingerprint(immutableAdmission(previous.receipt)) !==
            fingerprint(immutableAdmission(pinned.receipt)) ||
            fingerprint(previous.turn.policy) !== fingerprint(policy))
        ) {
          throw new WorkspaceError("command_reused", "Turn admission changed during export");
        }

        if (pinned && previous.turn.status === "queued") {
          const [started] = await tx
            .update(assistantTurns)
            .set({ status: "running", updatedAt: new Date() })
            .where(turnScope(workspaceId, turnId))
            .returning();

          return { ...previous.receipt, ...publicTurn(started!) };
        }

        // In particular, a lost export response cannot restart a terminal turn.
        return previous.receipt;
      }

      if (policy === null || policy === undefined) {
        throw new WorkspaceError("service_unavailable", "Assistant inference is disabled");
      }

      const pinnedPolicy = policySchema.parse(policy);

      await requireIdleThread(tx, workspaceId, threadId);
      const predecessor = await latestMessage(tx, workspaceId, threadId);

      const sequence = (predecessor?.sequence ?? 0) + 1;

      if (
        pinned &&
        (pinned.receipt.acceptanceSequence !== sequence ||
          pinned.receipt.previousMessageId !== (predecessor?.id ?? null))
      ) {
        throw new AdmissionExportRejectedError("order_changed");
      }

      const now = new Date();

      const [turn] = await tx
        .insert(assistantTurns)
        .values({
          workspaceId,
          id: turnId,
          actorId: principal.id,
          threadId,
          status: pinned ? "running" : "queued",
          text: input.text,
          policy: pinnedPolicy,
          traceContext: traceContext
            ? (withTraceContext(traceContext, captureTraceContext) ?? null)
            : null,
          fingerprint: hash,
          createdAt: pinned ? new Date(pinned.receipt.createdAt) : now,
          updatedAt: pinned ? new Date(pinned.receipt.updatedAt) : now,
        })
        .onConflictDoNothing()
        .returning();

      if (!turn) {
        // The same command may have raced in a different thread.
        throw new WorkspaceError("command_reused", "Turn ID was used for different inputs");
      }

      const [message] = await tx
        .insert(assistantMessages)
        .values({
          workspaceId,
          id:
            pinned?.receipt.userMessage.id ?? deterministicId(workspaceId, turnId, "user-message"),
          threadId,
          turnId,
          role: "user",
          text: input.text,
          sequence,
          createdAt: pinned ? new Date(pinned.receipt.userMessage.createdAt) : now,
        })
        .returning();

      await tx
        .update(assistantThreads)
        .set({
          title: thread.title === "New conversation" ? input.text.slice(0, 100) : thread.title,
          updatedAt: now,
        })
        .where(
          and(eq(assistantThreads.workspaceId, workspaceId), eq(assistantThreads.id, threadId)),
        );

      return assistantSendReceiptSchema.parse({
        ...publicTurn(turn),
        userMessage: publicMessage(message!),
        acceptanceSequence: message!.sequence,
        previousMessageId: predecessor?.id ?? null,
        replayed: false,
      });
    });
  }

  return {
    async authorizeThread(
      principal: Principal,
      workspaceId: string,
      threadId: string,
    ): Promise<void> {
      idSchema.parse(principal.id);
      idSchema.parse(workspaceId);
      idSchema.parse(threadId);

      await db.transaction(async (tx) => {
        await authorize(tx, principal, workspaceId);
        await requireThread(tx, principal, workspaceId, threadId);
      });
    },

    async prepareAdmission(
      principal: Principal,
      value: AdmissionInput,
    ): Promise<{
      thread: AssistantThread;
      existing: AssistantSendReceipt | null;
      previousMessageId: string | null;
      acceptanceSequence: number;
      userMessageId: string;
    }> {
      const input = sendAssistantTurnSchema.parse(value);

      const { workspaceId, threadId, turnId } = input;

      const hash = fingerprint({ actorId: principal.id, ...input });

      idSchema.parse(principal.id);
      idSchema.parse(workspaceId);
      idSchema.parse(threadId);

      return db.transaction(async (tx) => {
        await authorize(tx, principal, workspaceId);
        await requireThread(tx, principal, workspaceId, threadId);

        // Keep the lifecycle order and shared thread fence used by acceptance.
        // Revocation/deletion cannot pass these locks while preparation is live.
        const [thread] = await tx
          .select()
          .from(assistantThreads)
          .where(
            and(eq(assistantThreads.workspaceId, workspaceId), eq(assistantThreads.id, threadId)),
          )
          .for("share");

        if (!thread) {
          throw new WorkspaceError("not_found", "Conversation not found");
        }

        const [snapshot] = await tx
          .select({
            turnExists: sql<boolean>`exists (
              select 1 from assistant_turns t
              where t.workspace_id = ${workspaceId}::uuid and t.id = ${turnId}::uuid
            )`,
            pendingTurnId: sql<string | null>`(
              select t.id from assistant_turns t
              where t.workspace_id = ${workspaceId}::uuid
                and t.thread_id = ${threadId}::uuid
                and t.status in ('queued', 'running')
              limit 1
            )`,
            predecessorId: sql<string | null>`(
              select m.id from assistant_messages m
              where m.workspace_id = ${workspaceId}::uuid
                and m.thread_id = ${threadId}::uuid
              order by m.sequence desc limit 1
            )`,
            predecessorSequence: sql<number | null>`(
              select m.sequence from assistant_messages m
              where m.workspace_id = ${workspaceId}::uuid
                and m.thread_id = ${threadId}::uuid
              order by m.sequence desc limit 1
            )`,
          })
          .from(assistantThreads)
          .where(
            and(eq(assistantThreads.workspaceId, workspaceId), eq(assistantThreads.id, threadId)),
          )
          .limit(1);

        if (!snapshot) {
          throw new Error("Locked conversation snapshot is unavailable");
        }

        if (snapshot.turnExists) {
          const previous = await existingAdmission(tx, principal, input, hash);

          if (!previous) {
            throw new WorkspaceError("command_reused", "Turn ID was used for different inputs");
          }

          return {
            thread: publicThread(thread),
            existing: previous.receipt,
            previousMessageId: previous.receipt.previousMessageId,
            acceptanceSequence: previous.receipt.acceptanceSequence,
            userMessageId: previous.receipt.userMessage.id,
          };
        }

        if (snapshot.pendingTurnId) {
          throw new WorkspaceError("conflict", "Wait for the active assistant turn");
        }

        return {
          thread: publicThread(thread),
          existing: null,
          previousMessageId: snapshot.predecessorId,
          acceptanceSequence: (snapshot.predecessorSequence ?? 0) + 1,
          userMessageId: deterministicId(workspaceId, turnId, "user-message"),
        };
      });
    },

    async exportAdmission(
      execution: AssistantExecution,
      value: AssistantSendReceipt,
    ): Promise<AssistantTurn> {
      try {
        const receipt = assistantSendReceiptSchema.parse(value);

        const input = sendAssistantTurnSchema.parse({
          workspaceId: execution.workspaceId,
          threadId: execution.thread.id,
          turnId: execution.turn.id,
          text: execution.text,
        });

        if (
          receipt.id !== input.turnId ||
          receipt.threadId !== input.threadId ||
          execution.turn.threadId !== input.threadId ||
          new Date(execution.turn.createdAt).getTime() !== new Date(receipt.createdAt).getTime() ||
          receipt.userMessage.threadId !== input.threadId ||
          receipt.userMessage.turnId !== input.turnId ||
          receipt.userMessage.text !== input.text ||
          receipt.userMessage.tools.length !== 0 ||
          receipt.userMessage.sources.length !== 0
        ) {
          throw new WorkspaceError("command_reused", "Turn admission does not match execution");
        }

        const accepted = await acceptTurn(
          execution.principal,
          input,
          execution.policy,
          execution.traceContext ?? undefined,
          { receipt, noteId: execution.thread.noteId },
        );

        return {
          id: accepted.id,
          threadId: accepted.threadId,
          status: accepted.status,
          error: accepted.error,
          createdAt: accepted.createdAt,
          updatedAt: accepted.updatedAt,
        };
      } catch (error) {
        if (error instanceof WorkspaceError) {
          if (error.code === "forbidden") {
            throw new AdmissionExportRejectedError("access_lost");
          }

          if (error.code === "not_found") {
            throw new AdmissionExportRejectedError("scope_missing");
          }

          if (error.code === "command_reused") {
            throw new AdmissionExportRejectedError("identity_conflict");
          }
        }

        // Busy threads and unknown database outcomes retain their retry semantics.
        throw error;
      }
    },

    requestTurnReceipt(
      principal: Principal,
      workspaceId: string,
      threadId: string,
      turnId: string,
      text: string,
      policy: unknown,
      traceContext?: TraceCarrier,
    ): Promise<AssistantSendReceipt> {
      return acceptTurn(principal, { workspaceId, threadId, turnId, text }, policy, traceContext);
    },
  };
}
