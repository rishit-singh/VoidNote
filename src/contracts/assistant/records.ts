import { z } from "zod";

const id = z.uuid();

const timestamp = z.iso.datetime({ offset: true });

/** Total distinct dependencies, including recursive provenance, in one publication. */
export const ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT = 256;

/** Independently bound internal research publication/finding/evidence validation work. */
export const ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT = 256;

/** Retrieval pages remain smaller than the cumulative publication envelope. */
export const ASSISTANT_TOOL_SOURCE_LIMIT = 100;

export const assistantTurnStatusSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
]);

export const assistantSourceSchema = z.object({
  kind: z.enum([
    "note",
    "summary",
    "transcript",
    "person",
    "message",
    "url",
    "memory",
    "artifact",
    "research-finding",
    "research-report",
  ]),
  id: z.string().min(1).max(2000),
  label: z.string().max(300),
  revision: z.number().int().nonnegative().optional(),
  contactRevision: z.number().int().nonnegative().optional(),
  url: z
    .url()
    .max(2000)
    .refine((value) => {
      const target = new URL(value);

      return ["http:", "https:"].includes(target.protocol) && !target.username && !target.password;
    })
    .optional(),
  noteId: id.optional(),
  recordingId: id.optional(),
  runId: id.optional(),
  researchRunId: id.optional(),
  researchBatchId: id.optional(),
  researchReportVersion: z.literal("research-report-v1").optional(),
  researchReportDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  researchFindingDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  startSeconds: z.number().nonnegative().max(7200).optional(),
  endSeconds: z.number().nonnegative().max(7200).optional(),
});

export const assistantToolResultSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(100),
  status: z.enum(["running", "succeeded", "failed", "uncertain"]),
  summary: z.string().max(4000),
  sources: z.array(assistantSourceSchema).max(ASSISTANT_TOOL_SOURCE_LIMIT),
});

export const assistantMessageSchema = z.object({
  id,
  threadId: id,
  turnId: id,
  role: z.enum(["user", "assistant"]),
  text: z.string().max(100_000),
  tools: z.array(assistantToolResultSchema).max(100),
  sources: z.array(assistantSourceSchema).max(ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT),
  createdAt: timestamp,
});

export const assistantTurnSchema = z.object({
  id,
  threadId: id,
  status: assistantTurnStatusSchema,
  error: z.string().max(1000).nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

export type AssistantTurn = z.infer<typeof assistantTurnSchema>;
export type AssistantMessage = z.infer<typeof assistantMessageSchema>;
export type AssistantToolResult = z.infer<typeof assistantToolResultSchema>;
export type AssistantSource = z.infer<typeof assistantSourceSchema>;

export type AssistantSourceClosure = {
  source: AssistantSource;
  dependencies: AssistantSource[];
  validationDependencies?: string[];
};

/** Presentation may change; no revision, scope, digest or playback anchor may disappear. */
export function assistantSourceIdentity(source: AssistantSource): string {
  return JSON.stringify(
    Object.entries(source)
      .filter(([key, value]) => key !== "label" && value !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}
