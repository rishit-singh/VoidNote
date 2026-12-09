import { z } from "zod";

export const assistantPolicySchema = z.object({
  version: z.literal("assistant-v1"),
  skillVersion: z.enum([
    "assistant-skills-v1",
    "assistant-skills-v2",
    "assistant-skills-v3",
    "assistant-skills-v4",
    "assistant-skills-v5",
    "assistant-skills-v6",
    "assistant-skills-v7",
    "assistant-skills-v8",
    "assistant-skills-v9",
  ]),
  // Omitted on historical turns: retain their text-only history projection.
  historyVersion: z.enum(["receipts-v1"]).optional(),
  model: z.string().trim().min(1).max(200),
  // Historical policies remain readable; new executions do not use allowances.
  budgetId: z.uuid().optional(),
  rateVersionId: z.uuid().optional(),
  reasoningEffort: z.enum(["none", "low", "high"]).default("none"),
  // Historical omission defaults are independent of new-admission defaults below.
  maxSteps: z.number().int().min(1).max(48).default(4),
  maxToolCalls: z.number().int().min(1).max(64).default(10),
  maxOutputTokens: z.number().int().min(128).max(8192).default(2048),
  timeoutMs: z.number().int().min(1000).max(180_000).default(90_000),
  maxContextBytes: z.number().int().min(4000).max(256_000).default(96_000),
  maxToolResultBytes: z.number().int().min(1000).max(64_000).default(24_000),
  maxHistoryMessages: z.number().int().min(1).max(100).default(30),
});

export type AssistantPolicy = z.infer<typeof assistantPolicySchema>;

/** Enable after all HTTP/DO instances run the new gateway, so old SQL writers
 * cannot race native acceptance during the first deployment.
 */
export function usesNativeAssistantAdmission(env: { ASSISTANT_NATIVE_ACCEPTANCE?: string }) {
  return env.ASSISTANT_NATIVE_ACCEPTANCE === "true";
}

function integerSetting(schema: z.ZodNumber, fallback: number) {
  return z
    .string()
    .trim()
    .regex(/^\d+$/, "Expected an integer.")
    .transform(Number)
    .pipe(schema)
    .default(fallback);
}

const assistantEnvironmentSchema = z
  .object({
    ASSISTANT_MODEL: assistantPolicySchema.shape.model,
    ASSISTANT_REASONING_EFFORT: assistantPolicySchema.shape.reasoningEffort,
    ASSISTANT_MAX_STEPS: integerSetting(
      assistantPolicySchema.shape.maxSteps.removeDefault().min(2),
      24,
    ),
    ASSISTANT_MAX_TOOL_CALLS: integerSetting(
      assistantPolicySchema.shape.maxToolCalls.removeDefault(),
      32,
    ),
    ASSISTANT_MAX_CONTEXT_BYTES: integerSetting(
      assistantPolicySchema.shape.maxContextBytes.removeDefault(),
      144_000,
    ),
    ASSISTANT_MAX_TOOL_RESULT_BYTES: integerSetting(
      assistantPolicySchema.shape.maxToolResultBytes.removeDefault(),
      24_000,
    ),
    ASSISTANT_MAX_OUTPUT_TOKENS: integerSetting(
      assistantPolicySchema.shape.maxOutputTokens.removeDefault(),
      4096,
    ),
    ASSISTANT_TIMEOUT_MS: integerSetting(
      assistantPolicySchema.shape.timeoutMs.removeDefault(),
      180_000,
    ),
    ASSISTANT_MAX_HISTORY_MESSAGES: integerSetting(
      assistantPolicySchema.shape.maxHistoryMessages.removeDefault(),
      30,
    ),
  })
  .refine(
    (settings) => settings.ASSISTANT_MAX_TOOL_RESULT_BYTES < settings.ASSISTANT_MAX_CONTEXT_BYTES,
    {
      path: ["ASSISTANT_MAX_TOOL_RESULT_BYTES"],
      message: "Tool results must leave room for the request envelope.",
    },
  );

export type AssistantPolicyEnvironment = Partial<
  Record<keyof z.input<typeof assistantEnvironmentSchema>, string>
> & {
  ASSISTANT_ENABLED?: string;
  // Retained for historical callers; admission no longer consumes allowances.
  ASSISTANT_BUDGET_ID?: string;
  ASSISTANT_RATE_VERSION_ID?: string;
};

export class AssistantConfigurationError extends Error {
  readonly code = "ASSISTANT_INVALID_CONFIGURATION";
  readonly settings: string[];

  constructor(settings: string[]) {
    super(`Invalid Assistant configuration: ${settings.join(", ")}.`);
    this.name = "AssistantConfigurationError";
    this.settings = settings;
  }
}

export function readAssistantPolicy(env: AssistantPolicyEnvironment): AssistantPolicy | null {
  if (env.ASSISTANT_ENABLED !== "true") {
    return null;
  }

  const parsed = assistantEnvironmentSchema.safeParse(env);

  if (!parsed.success) {
    // Publish setting names, never their values or provider configuration.
    throw new AssistantConfigurationError([
      ...new Set(parsed.error.issues.map((issue) => String(issue.path[0]))),
    ]);
  }

  const settings = parsed.data;

  return assistantPolicySchema.parse({
    version: "assistant-v1",
    skillVersion: "assistant-skills-v9",
    historyVersion: "receipts-v1",
    // Leave a final tool-free synthesis step after skill activation and paging.
    maxSteps: settings.ASSISTANT_MAX_STEPS,
    maxToolCalls: settings.ASSISTANT_MAX_TOOL_CALLS,
    maxContextBytes: settings.ASSISTANT_MAX_CONTEXT_BYTES,
    maxToolResultBytes: settings.ASSISTANT_MAX_TOOL_RESULT_BYTES,
    maxOutputTokens: settings.ASSISTANT_MAX_OUTPUT_TOKENS,
    timeoutMs: settings.ASSISTANT_TIMEOUT_MS,
    maxHistoryMessages: settings.ASSISTANT_MAX_HISTORY_MESSAGES,
    reasoningEffort: settings.ASSISTANT_REASONING_EFFORT,
    model: settings.ASSISTANT_MODEL,
  });
}
