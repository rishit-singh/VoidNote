import { z } from "zod";

import { assistantMessageSchema, assistantTurnSchema } from "./records";

/** Internal SQL acknowledgement. Public turn parsers deliberately strip this
 * metadata; persisted DO callers may still receive the plain terminal turn.
 */
export const assistantPublicationSchema = z.object({
  workspaceId: z.uuid(),
  actorId: z.uuid(),
  userMessage: assistantMessageSchema,
  message: assistantMessageSchema,
  acceptanceSequence: z.number().int().positive(),
  sequence: z.number().int().positive(),
  predecessorSequence: z.number().int().nonnegative(),
  predecessorMessageId: z.uuid().nullable(),
});

export const assistantPublicationReceiptSchema = assistantTurnSchema.extend({
  status: z.literal("succeeded"),
  publication: assistantPublicationSchema,
});

export type AssistantPublication = z.infer<typeof assistantPublicationSchema>;
export type AssistantPublicationReceipt = z.infer<typeof assistantPublicationReceiptSchema>;
