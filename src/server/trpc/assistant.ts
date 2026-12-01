import "server-only";

import { z } from "zod";

import { readAssistantAdmissionHistory } from "@/ai/assistant/admission-history";
import {
  assistantArtifactListItemSchema,
  assistantArtifactSchema,
  assistantHistoryInputSchema,
  assistantHistorySchema,
  assistantMessageSchema,
  assistantOutputLeaseSchema,
  assistantOutputMessageScopeSchema,
  assistantOutputScopeSchema,
  assistantOutputThreadScopeSchema,
  assistantScopeSchema,
  assistantSendReceiptSchema,
  assistantThreadSchema,
  assistantTurnSchema,
  openAssistantThreadSchema,
  sendAssistantTurnSchema,
} from "@/contracts/assistant";
import { assistantRejectedAdmissionSchema } from "@/contracts/assistant/admission";
import {
  conversationSummarySchema,
  conversationSummaryScopeSchema,
} from "@/contracts/conversation-summaries";
import { WorkspaceError } from "@/contracts/workspace";
import { createAssistantRepository } from "@/db/assistant";
import { withDatabase } from "@/db/client";
import { createConversationSummaryRepository } from "@/db/conversation-summaries";
import {
  acceptAssistantTurn,
  assistantAgent,
  assistantPolicy,
  createAssistantOutputLease,
  createAssistantThreadOutputLease,
  nativeAssistantAdmissionEnabled,
  notifyAssistantTurn,
} from "@/server/assistant";
import { captureTraceContext } from "@/telemetry/context";
import { enrichOperation } from "@/telemetry/operations";

import { authenticatedProcedure as procedure, router } from "./init";

function repository<T>(work: (repo: ReturnType<typeof createAssistantRepository>) => Promise<T>) {
  return withDatabase((db) => work(createAssistantRepository(db)));
}

export const assistantRouter = router({
  rejectedAdmissions: procedure
    .input(
      assistantScopeSchema.extend({
        threadId: z.uuid(),
        cursor: z.string().max(200).optional(),
        revision: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
    )
    .output(
      z.object({
        items: z.array(assistantRejectedAdmissionSchema),
        nextCursor: z.string().nullable(),
      }),
    )
    .query(async ({ ctx, input }) => {
      if (!nativeAssistantAdmissionEnabled()) {
        await repository((repo) =>
          repo.authorizeThread(ctx.principal, input.workspaceId, input.threadId),
        );

        return { items: [], nextCursor: null };
      }

      return assistantAgent(input).rejectedAdmissions({
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        limit: input.limit,
        ...(input.cursor ? { cursor: input.cursor } : {}),
        actorId: ctx.principal.id,
      });
    }),
  conversationSummary: procedure
    .input(conversationSummaryScopeSchema)
    .output(conversationSummarySchema.nullable())
    .query(({ ctx, input }) =>
      withDatabase((db) =>
        createConversationSummaryRepository(db).latest(
          ctx.principal,
          input.workspaceId,
          input.threadId,
        ),
      ),
    ),
  outputLease: procedure
    .input(assistantOutputScopeSchema)
    .output(assistantOutputLeaseSchema)
    .mutation(({ ctx, input }) => createAssistantOutputLease(ctx.principal, input)),
  outputThreadLease: procedure
    .input(assistantOutputThreadScopeSchema)
    .output(assistantOutputLeaseSchema)
    .mutation(({ ctx, input }) => createAssistantThreadOutputLease(ctx.principal, input)),
  outputMessage: procedure
    .input(assistantOutputMessageScopeSchema)
    .output(assistantMessageSchema.nullable())
    .query(({ ctx, input }) =>
      repository((repo) =>
        repo.outputMessage(ctx.principal, input.workspaceId, input.threadId, input.turnId),
      ),
    ),
  availability: procedure
    .input(assistantScopeSchema)
    .output(z.object({ enabled: z.boolean(), reason: z.string().nullable() }))
    .query(async ({ ctx, input }) => {
      const policy = assistantPolicy();

      return withDatabase(async (db) => {
        await createAssistantRepository(db).listThreads(ctx.principal, input.workspaceId);

        if (!policy) {
          return {
            enabled: false,
            reason: "Assistant inference needs an enabled, configured model.",
          };
        }

        return {
          enabled: true,
          reason: null,
        };
      });
    }),
  threads: procedure
    .input(assistantScopeSchema.extend({ noteId: z.uuid().nullable().optional() }))
    .output(z.array(assistantThreadSchema))
    .query(({ ctx, input }) =>
      repository((repo) => repo.listThreads(ctx.principal, input.workspaceId, input.noteId)),
    ),
  open: procedure
    .input(openAssistantThreadSchema)
    .output(assistantThreadSchema)
    .mutation(({ ctx, input }) =>
      repository((repo) =>
        repo.openThread(ctx.principal, input.workspaceId, input.threadId, input.noteId),
      ),
    ),
  history: procedure
    .input(assistantHistoryInputSchema)
    .output(assistantHistorySchema)
    .query(({ ctx, input }) =>
      readAssistantAdmissionHistory({
        readAdmission: () =>
          input.cursor || !nativeAssistantAdmissionEnabled()
            ? Promise.resolve(null)
            : assistantAgent(input).admissionSnapshot({
                workspaceId: input.workspaceId,
                threadId: input.threadId,
                actorId: ctx.principal.id,
              }),
        readHistory: (rejectedAdmissionId) =>
          repository((repo) =>
            repo.history(
              ctx.principal,
              input.workspaceId,
              input.threadId,
              input.cursor,
              input.limit,
              rejectedAdmissionId,
            ),
          ),
      }),
    ),
  send: procedure
    .input(sendAssistantTurnSchema.extend({ acceptance: z.literal("durable-v1").optional() }))
    .output(assistantSendReceiptSchema)
    .mutation(async ({ ctx, input }) => {
      enrichOperation({ "voidnote.request.input": input });

      if (!nativeAssistantAdmissionEnabled()) {
        const receipt = await repository((repo) =>
          repo.requestTurnReceipt(
            ctx.principal,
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

      return acceptAssistantTurn(ctx.principal, input);
    }),
  cancel: procedure
    .input(assistantScopeSchema.extend({ turnId: z.uuid(), threadId: z.uuid().optional() }))
    .output(assistantTurnSchema)
    .mutation(async ({ ctx, input }) => {
      if (nativeAssistantAdmissionEnabled()) {
        const threadId =
          input.threadId ??
          (await repository((repo) => repo.getTurn(ctx.principal, input.workspaceId, input.turnId)))
            .threadId;

        const native = await assistantAgent({ ...input, threadId }).cancelAcceptedTurn({
          ...input,
          threadId,
          actorId: ctx.principal.id,
        });

        if (native) {
          return native;
        }
      }

      const turn = await repository((repo) =>
        repo.cancelTurn(ctx.principal, input.workspaceId, input.turnId),
      );

      if (turn.status === "cancelled") {
        notifyAssistantTurn(input.workspaceId, turn.threadId, turn.id, true);
      }

      return turn;
    }),
  artifacts: procedure
    .input(assistantScopeSchema.extend({ noteId: z.uuid().nullable().optional() }))
    .output(z.array(assistantArtifactListItemSchema))
    .query(({ ctx, input }) =>
      repository((repo) => repo.listArtifacts(ctx.principal, input.workspaceId, input.noteId)),
    ),
  artifact: procedure
    .input(assistantScopeSchema.extend({ id: z.uuid() }))
    .output(assistantArtifactSchema)
    .query(async ({ ctx, input }) => {
      const artifact = await repository((repo) =>
        repo.getArtifact(ctx.principal, input.workspaceId, input.id),
      );

      if (!artifact) {
        throw new WorkspaceError("not_found", "Artifact not found.");
      }

      return artifact;
    }),
});
