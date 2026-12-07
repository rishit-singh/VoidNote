import "server-only";

import { z } from "zod";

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
import ask from "@/server/ask";

import { authenticatedProcedure as procedure, router } from "./init";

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
    .query(({ ctx, input }) => ask.read.rejectedAdmissions({ ...input, principal: ctx.principal })),
  conversationSummary: procedure
    .input(conversationSummaryScopeSchema)
    .output(conversationSummarySchema.nullable())
    .query(({ ctx, input }) =>
      ask.read.conversationSummary({ ...input, principal: ctx.principal }),
    ),
  outputLease: procedure
    .input(assistantOutputScopeSchema)
    .output(assistantOutputLeaseSchema)
    .mutation(({ ctx, input }) => ask.commands.outputLease({ ...input, principal: ctx.principal })),
  outputThreadLease: procedure
    .input(assistantOutputThreadScopeSchema)
    .output(assistantOutputLeaseSchema)
    .mutation(({ ctx, input }) =>
      ask.commands.threadOutputLease({ ...input, principal: ctx.principal }),
    ),
  outputMessage: procedure
    .input(assistantOutputMessageScopeSchema)
    .output(assistantMessageSchema.nullable())
    .query(({ ctx, input }) => ask.read.outputMessage({ ...input, principal: ctx.principal })),
  availability: procedure
    .input(assistantScopeSchema)
    .output(z.object({ enabled: z.boolean(), reason: z.string().nullable() }))
    .query(({ ctx, input }) => ask.read.availability({ ...input, principal: ctx.principal })),
  threads: procedure
    .input(assistantScopeSchema.extend({ noteId: z.uuid().nullable().optional() }))
    .output(z.array(assistantThreadSchema))
    .query(({ ctx, input }) => ask.read.threads({ ...input, principal: ctx.principal })),
  open: procedure
    .input(openAssistantThreadSchema)
    .output(assistantThreadSchema)
    .mutation(({ ctx, input }) => ask.commands.open({ ...input, principal: ctx.principal })),
  history: procedure
    .input(assistantHistoryInputSchema)
    .output(assistantHistorySchema)
    .query(({ ctx, input }) => ask.read.history({ ...input, principal: ctx.principal })),
  send: procedure
    .input(sendAssistantTurnSchema.extend({ acceptance: z.literal("durable-v1").optional() }))
    .output(assistantSendReceiptSchema)
    .mutation(({ ctx, input }) => ask.commands.send({ ...input, principal: ctx.principal })),
  cancel: procedure
    .input(assistantScopeSchema.extend({ turnId: z.uuid(), threadId: z.uuid().optional() }))
    .output(assistantTurnSchema)
    .mutation(({ ctx, input }) => ask.commands.cancel({ ...input, principal: ctx.principal })),
  artifacts: procedure
    .input(assistantScopeSchema.extend({ noteId: z.uuid().nullable().optional() }))
    .output(z.array(assistantArtifactListItemSchema))
    .query(({ ctx, input }) => ask.read.artifacts({ ...input, principal: ctx.principal })),
  artifact: procedure
    .input(assistantScopeSchema.extend({ id: z.uuid() }))
    .output(assistantArtifactSchema)
    .query(({ ctx, input }) => ask.read.artifact({ ...input, principal: ctx.principal })),
});
