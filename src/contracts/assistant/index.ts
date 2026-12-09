import { z } from "zod";

import { assistantMessageSchema, assistantSourceSchema, assistantTurnSchema } from "./records";

export type {
  AssistantOutputAck,
  AssistantOutputFrame,
  AssistantOutputScope,
  AssistantOutputThread,
  AssistantOutputThreadScope,
  AssistantOutputV2Frame,
} from "./output.ts";
export {
  ASSISTANT_OUTPUT_LEASE_MS,
  ASSISTANT_OUTPUT_POLICY,
  ASSISTANT_OUTPUT_PROTOCOL,
  ASSISTANT_OUTPUT_PROTOCOL_V1,
  ASSISTANT_OUTPUT_PROTOCOL_V2,
  assistantOutputAckSchema,
  assistantOutputFrameSchema,
  assistantOutputLeaseSchema,
  assistantOutputMessageScopeSchema,
  assistantOutputReauthSchema,
  assistantOutputResumeSchema,
  assistantOutputScopeSchema,
  assistantOutputThreadSchema,
  assistantOutputThreadScopeSchema,
  assistantOutputV2FrameSchema,
} from "./output.ts";
export type {
  AssistantMessage,
  AssistantSource,
  AssistantSourceClosure,
  AssistantToolResult,
  AssistantTurn,
} from "./records";
export {
  ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT,
  ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT,
  ASSISTANT_TOOL_SOURCE_LIMIT,
  assistantMessageSchema,
  assistantSourceIdentity,
  assistantSourceSchema,
  assistantToolResultSchema,
  assistantTurnSchema,
  assistantTurnStatusSchema,
} from "./records";
export { ObsoleteResearchMemorySourceError } from "./research-memory";

const id = z.uuid();

const timestamp = z.iso.datetime({ offset: true });

export const assistantScopeSchema = z.object({ workspaceId: id });

export const assistantThreadSchema = z.object({
  id,
  noteId: id.nullable(),
  title: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** Atomic admission receipt; turn-only readers retain their existing shape. */
export const assistantSendReceiptSchema = assistantTurnSchema.extend({
  userMessage: assistantMessageSchema.extend({ role: z.literal("user") }),
  acceptanceSequence: z.number().int().positive(),
  // Immediate SQL predecessor at acceptance, including on historical replay.
  previousMessageId: id.nullable(),
  replayed: z.boolean(),
  projection: z.literal("rejected").optional(),
});

export const assistantHistorySchema = z.object({
  thread: assistantThreadSchema,
  messages: z.array(assistantMessageSchema),
  activeTurn: assistantTurnSchema.nullable(),
  latestTurn: assistantTurnSchema.nullable().optional(),
  latestAcceptanceSequence: z.number().int().nonnegative().optional(),
  rejectedAdmissionsRevision: z.string().max(200).nullable().optional(),
  latestRejectedAdmissionId: id.nullable().optional(),
  nextCursor: z.string().nullable(),
});

export const openAssistantThreadSchema = assistantScopeSchema.extend({
  threadId: id,
  noteId: id.nullable(),
});

export const sendAssistantTurnSchema = assistantScopeSchema.extend({
  threadId: id,
  turnId: id,
  text: z.string().trim().min(1).max(16_000),
});

export const assistantHistoryInputSchema = assistantScopeSchema.extend({
  threadId: id,
  cursor: z.string().max(2000).optional(),
  limit: z.number().int().min(1).max(50).default(30),
});

export const assistantMemorySchema = z.object({
  id,
  subjectId: id.nullable(),
  kind: z.enum(["preference", "claim", "working-summary"]),
  content: z.string().min(1).max(8000),
  provenance: z.enum(["user-stated", "source-supported", "agent-inferred"]),
  sources: z.array(assistantSourceSchema).max(30),
  status: z.enum(["active", "invalidated", "expired", "needs-review"]),
  revision: z.number().int().positive(),
  expiresAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

export const rememberAssistantMemorySchema = z.object({
  operationId: id,
  subjectId: id.nullable(),
  kind: assistantMemorySchema.shape.kind,
  content: assistantMemorySchema.shape.content,
  provenance: assistantMemorySchema.shape.provenance,
  sources: assistantMemorySchema.shape.sources,
  expiresAt: timestamp.nullable(),
});

export const assistantArtifactSchema = z.object({
  id,
  kind: z.enum(["note", "file", "annotation"]),
  noteId: id.nullable(),
  name: z.string().min(1).max(300),
  mediaType: z.enum(["text/plain", "text/markdown"]),
  content: z.string().max(100_000),
  sources: z.array(assistantSourceSchema).max(30),
  revision: z.number().int().positive(),
  createdAt: timestamp,
});

export const createAssistantArtifactSchema = z.object({
  operationId: id,
  kind: assistantArtifactSchema.shape.kind,
  noteId: id.nullable(),
  name: assistantArtifactSchema.shape.name,
  mediaType: assistantArtifactSchema.shape.mediaType,
  content: assistantArtifactSchema.shape.content,
  sources: assistantArtifactSchema.shape.sources,
});

export const assistantArtifactListItemSchema = assistantArtifactSchema.omit({ content: true });

export type AssistantThread = z.infer<typeof assistantThreadSchema>;
export type AssistantSendReceipt = z.infer<typeof assistantSendReceiptSchema>;
export type AssistantHistory = z.infer<typeof assistantHistorySchema>;
export type AssistantMemory = z.infer<typeof assistantMemorySchema>;
export type RememberAssistantMemory = z.infer<typeof rememberAssistantMemorySchema>;
export type AssistantArtifact = z.infer<typeof assistantArtifactSchema>;
export type AssistantArtifactListItem = z.infer<typeof assistantArtifactListItemSchema>;
export type CreateAssistantArtifact = z.infer<typeof createAssistantArtifactSchema>;
