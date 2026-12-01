import { z } from "zod";

export const assistantOutputScopeSchema = z
  .object({
    workspaceId: z.uuid(),
    threadId: z.uuid(),
    turnId: z.uuid(),
  })
  .strict();

export type AssistantOutputScope = z.infer<typeof assistantOutputScopeSchema>;

export const assistantOutputThreadScopeSchema = z
  .object({
    workspaceId: z.uuid(),
    threadId: z.uuid(),
  })
  .strict();

export type AssistantOutputThreadScope = z.infer<typeof assistantOutputThreadScopeSchema>;

export const assistantOutputMessageScopeSchema = assistantOutputThreadScopeSchema
  .extend({ turnId: z.uuid() })
  .strict();

export const assistantOutputThreadSchema = z
  .object({
    threadId: z.uuid(),
    turn: z
      .object({
        id: z.uuid(),
        threadId: z.uuid(),
        status: z.enum(["queued", "running", "succeeded", "failed", "cancelled", "interrupted"]),
      })
      .nullable(),
  })
  .nullable();

export type AssistantOutputThread = z.infer<typeof assistantOutputThreadSchema>;

export const assistantOutputLeaseSchema = z
  .object({
    ticket: z.string().regex(/^[a-f0-9]{64}$/),
    expiresAt: z.string().datetime(),
  })
  .strict();

const outputRange = {
  streamId: z.string().min(1).max(256),
  turnId: z.uuid(),
  from: z.number().int().nonnegative(),
  next: z.number().int().nonnegative(),
  text: z.string().max(64_000),
};

export const assistantOutputV2FrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("delta"), ...outputRange }).strict(),
  z.object({ type: z.literal("reset"), ...outputRange }).strict(),
  z
    .object({
      type: z.literal("terminal"),
      turnId: z.uuid(),
      status: z.enum(["succeeded", "failed", "cancelled", "interrupted"]),
    })
    .strict(),
]);

export type AssistantOutputV2Frame = z.infer<typeof assistantOutputV2FrameSchema>;

export const assistantOutputFrameSchema = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("snapshot"), turnId: z.uuid(), text: z.string().max(64_000) })
    .strict(),
  z
    .object({
      type: z.literal("terminal"),
      turnId: z.uuid(),
      status: z.enum(["succeeded", "failed", "cancelled", "interrupted"]),
    })
    .strict(),
]);

export type AssistantOutputFrame = z.infer<typeof assistantOutputFrameSchema>;

// v1 is intentionally retained as a protocol identifier for clients deployed
// before the thread-scoped contract; new clients negotiate v2 only.
export const ASSISTANT_OUTPUT_PROTOCOL = "voidnote-output-v1";
export const ASSISTANT_OUTPUT_PROTOCOL_V1 = "voidnote-output-v1";
export const ASSISTANT_OUTPUT_PROTOCOL_V2 = "voidnote-output-v2";
export const assistantOutputAckSchema = z
  .object({
    type: z.literal("ack"),
    connectionId: z.string().regex(/^[a-f0-9]{32}$/),
    streamId: z.string().min(1).max(256),
    turnId: z.uuid(),
    next: z.number().int().nonnegative(),
  })
  .strict();
export type AssistantOutputAck = z.infer<typeof assistantOutputAckSchema>;
export const assistantOutputReauthSchema = z
  .object({
    type: z.literal("reauth"),
    connectionId: z.string().regex(/^[a-f0-9]{32}$/),
    ticket: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export const assistantOutputResumeSchema = z
  .object({
    type: z.literal("resume"),
    connectionId: z.string().regex(/^[a-f0-9]{32}$/),
  })
  .strict();
export const ASSISTANT_OUTPUT_LEASE_MS = 30_000;
export const ASSISTANT_OUTPUT_POLICY = {
  maxFrameBytes: 400_000,
  maxQueuedBytes: 400_000,
  maxUnacknowledgedRanges: 1,
  maxTextLength: 64_000,
  maxReplaySegments: 4_096,
  maxReplayBytes: 8 * 1024 * 1024,
} as const;
