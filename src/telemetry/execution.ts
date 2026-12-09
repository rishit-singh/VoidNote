import { AsyncLocalStorage } from "node:async_hooks";
import { context as otelContext, trace, type Tracer } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  AlwaysOnSampler,
  BasicTracerProvider,
  ParentBasedSampler,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { ZodError } from "zod";
import { WorkspaceError } from "../contracts/workspace";
import { ResearchSourceError } from "../ai/research/source-errors";
import { SummaryOutputValidationError } from "../contracts/analysis";
import type { ResearchExtractionFailureCode } from "../ai/research";
import { reportDiagnostic } from "./diagnostics";
import { ensureTraceContext } from "./context";
import { liveSpanProcessor } from "./live";
import { telemetryConfiguration } from "../config/telemetry";

type Scope = {
  workspaceId: string;
  turnId?: string;
  jobId?: string;
  batchId?: string;
  personId?: string;
  requestId?: string;
  runId?: string;
  questionId?: string;
  actorId?: string;
  originTurnId?: string;
  generation?: number;
};
type Details = {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  failureCode?:
    ResearchExtractionFailureCode | "invalid_evidence" | "invalid_report" | "provider_error";
  stage?: string;
  promptVersion?: string;
  policyVersion?: string;
  actorType?: "user" | "assistant" | "agent" | "workflow" | "reconciliation";
  finishReason?: string;
  candidateCount?: number;
  selectedSourceCount?: number;
  reusedSourceCount?: number;
  sourceBytes?: number;
  contextBytes?: number;
  answeredQuestionCount?: number;
  rejectedQuestionCount?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  lookupOutcome?: "hit" | "miss" | "stale" | "unknown";
};

type Attribute = {
  key: string;
  value: { stringValue: string } | { intValue: string };
};
type Context = {
  tracer: Tracer;
  processor: SpanProcessor;
  ended: boolean;
};

// One context per actual invocation, never a persisted span or a global current job.
const executions = new AsyncLocalStorage<Context>();
const uuid = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const operation = /^[a-z][a-z0-9_.-]{0,79}$/;
const MAX_ERROR_CAUSES = 5;

function text(key: string, value: string): Attribute {
  return { key, value: { stringValue: value } };
}

function identifiers(scope: Scope): Attribute[] {
  return Object.entries(scope).flatMap(([key, value]) => {
    if (key === "generation" && Number.isSafeInteger(value) && Number(value) > 0) {
      return [{ key: "voidnote.generation", value: { intValue: String(value) } }];
    }
    if (
      ![
        "workspaceId",
        "turnId",
        "jobId",
        "batchId",
        "personId",
        "requestId",
        "runId",
        "questionId",
        "actorId",
        "originTurnId",
      ].includes(key) ||
      typeof value !== "string" ||
      !uuid.test(value)
    ) {
      return [];
    }
    const field = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    return [text(`voidnote.${field}`, value)];
  });
}

/** Stable categories only: provider/database messages may contain source content. */
function errorType(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  if (error instanceof ResearchSourceError) return "ResearchSourceError";
  if (error instanceof SummaryOutputValidationError) return "SummaryOutputValidationError";
  if (error instanceof WorkspaceError) return "WorkspaceError";
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof ZodError) return "ZodError";
  if (error instanceof DOMException && error.name === "AbortError") return "AbortError";
  if (error instanceof DOMException && error.name === "TimeoutError") return "TimeoutError";
  return "Error";
}

const workspaceErrorCodes = new Set(["forbidden", "not_found", "conflict", "invalid_cursor"]);

/** Export only bounded exception metadata; never messages or arbitrary properties. */
function safeCauseAttributes(error: unknown): Attribute[] {
  const attributes = new Map<string, Attribute>();
  const seen = new Set<object>();
  let current: unknown = error;
  let causeCount = 0;
  while (current instanceof Error && causeCount < MAX_ERROR_CAUSES) {
    try {
      const code: unknown = Reflect.get(current, "code");
      if (
        typeof code === "string" &&
        (/^[A-Z0-9]{5}$/.test(code) ||
          [
            "CONNECTION_CLOSED",
            "CONNECT_TIMEOUT",
            "CONNECTION_ENDED",
            "CONNECTION_DESTROYED",
            "CONNECTION_WRITE",
            "ECONNRESET",
            "ECONNREFUSED",
            "ETIMEDOUT",
          ].includes(code))
      ) {
        const key = causeCount === 0 ? "voidnote.error.code" : "voidnote.error.cause_code";
        attributes.set(key, text(key, code));
      }
    } catch {
      // Do not inspect untrusted exception getters beyond bounded metadata.
    }
    let cause: unknown;
    try {
      cause = Reflect.get(current, "cause");
    } catch {
      break;
    }
    if ((typeof cause !== "object" && typeof cause !== "function") || cause === null) break;
    if (seen.has(cause)) break;
    seen.add(cause);
    causeCount += 1;

    try {
      if (cause instanceof Error) {
        attributes.set(
          "voidnote.error.cause_type",
          text("voidnote.error.cause_type", errorType(cause)),
        );
      }
      if (cause instanceof WorkspaceError && workspaceErrorCodes.has(cause.code)) {
        attributes.set(
          "voidnote.error.domain_code",
          text("voidnote.error.domain_code", cause.code),
        );
      }
      const code: unknown = Reflect.get(cause, "code");
      if (typeof code === "string" && /^[A-Z0-9]{5}$/.test(code)) {
        attributes.set("db.sqlstate", text("db.sqlstate", code));
      }
    } catch {
      // Ignore exotic property accessors; diagnostics must never change domain behavior.
    }
    current = cause;
  }
  return [...attributes.values()];
}

function hasExportConfiguration(env: unknown): boolean {
  try {
    if (typeof env !== "object" || env === null) return false;
    return Boolean(Reflect.get(env, "LOGFIRE_TOKEN") || Reflect.get(env, "LOGFIRE_BASE_URL"));
  } catch {
    return true;
  }
}

/**
 * Actual nested operations share a trace and parent. Replayed/detached durable
 * invocations get new roots, correlated by stable product IDs, never fake parents.
 * Only bounded identifiers/categories are exported, never arguments or results.
 */
export async function executionTrace<T>(
  env: unknown,
  scope: Scope,
  name: string,
  work: () => Promise<T>,
  details: Details = {},
): Promise<T> {
  if (!uuid.test(scope.workspaceId) || !operation.test(name) || !hasExportConfiguration(env)) {
    return work();
  }
  let target: ReturnType<typeof telemetryConfiguration>;
  try {
    target = telemetryConfiguration(env);
  } catch {
    target = undefined;
  }
  if (!target) {
    reportDiagnostic({
      operation: "execution.export",
      outcome: "skipped",
      scope,
      details: { reason: "invalid_configuration" },
    });
    return work();
  }
  ensureTraceContext();
  const inherited = executions.getStore();
  const parent = inherited?.ended ? undefined : inherited;
  const external = trace.getActiveSpan()?.spanContext();
  if (external && trace.isSpanContextValid(external) && !(external.traceFlags & 1)) {
    return work();
  }
  const processor = parent?.processor ?? liveSpanProcessor(target);
  const tracer =
    parent?.tracer ??
    new BasicTracerProvider({
      resource: resourceFromAttributes({
        "service.name": "voidnote",
        ...(target.environment ? { "deployment.environment.name": target.environment } : {}),
      }),
      sampler: new ParentBasedSampler({ root: new AlwaysOnSampler() }),
      spanProcessors: [processor],
    }).getTracer("voidnote.execution");
  const context: Context = { tracer, processor, ended: false };
  const attributes = identifiers(scope);
  if (details.failureCode && /^[a-z_]{1,60}$/.test(details.failureCode)) {
    attributes.push(text("voidnote.failure_code", details.failureCode));
  }
  // Official AI SDK telemetry owns invoke_agent/execute_tool spans.
  if (details.model && /^@cf\/[a-zA-Z0-9._/-]{1,120}$/.test(details.model)) {
    attributes.push(text("gen_ai.request.model", details.model));
  }
  for (const [key, value] of [
    ["gen_ai.usage.input_tokens", details.inputTokens],
    ["gen_ai.usage.output_tokens", details.outputTokens],
    ["gen_ai.usage.cache_read.input_tokens", details.cachedInputTokens],
    ["gen_ai.usage.reasoning.output_tokens", details.reasoningTokens],
    ["voidnote.candidate_count", details.candidateCount],
    ["voidnote.selected_source_count", details.selectedSourceCount],
    ["voidnote.reused_source_count", details.reusedSourceCount],
    ["voidnote.source_bytes", details.sourceBytes],
    ["voidnote.context_bytes", details.contextBytes],
    ["voidnote.answered_question_count", details.answeredQuestionCount],
    ["voidnote.rejected_question_count", details.rejectedQuestionCount],
  ] as const) {
    if (value !== undefined && Number.isSafeInteger(value) && value >= 0) {
      attributes.push({ key, value: { intValue: String(value) } });
    }
  }
  for (const [key, value] of [
    ["voidnote.stage", details.stage],
    ["voidnote.prompt_version", details.promptVersion],
    ["voidnote.policy_version", details.policyVersion],
    ["voidnote.actor_type", details.actorType],
    ["voidnote.lookup_outcome", details.lookupOutcome],
    ["gen_ai.response.finish_reason", details.finishReason],
  ] as const) {
    if (typeof value === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(value)) {
      attributes.push(text(key, value));
    }
  }
  let failed = Boolean(details.failureCode);
  const parentContext =
    inherited?.ended && !external?.isRemote
      ? trace.deleteSpan(otelContext.active())
      : otelContext.active();
  const span = tracer.startSpan(
    name,
    {
      attributes: Object.fromEntries(
        attributes.map((item) => [
          item.key,
          "stringValue" in item.value ? item.value.stringValue : Number(item.value.intValue),
        ]),
      ),
    },
    parentContext,
  );
  const activeContext = trace.setSpan(otelContext.active(), span);
  return otelContext.with(activeContext, () =>
    executions.run(context, async () => {
      try {
        const result = await work();
        if (typeof result === "object" && result !== null && "status" in result) {
          const status = result.status;
          if (
            typeof status === "string" &&
            [
              "queued",
              "running",
              "succeeded",
              "completed",
              "partial",
              "failed",
              "uncertain",
              "blocked",
              "interrupted",
              "cancelled",
              "needs-input",
            ].includes(status)
          ) {
            attributes.push(text("voidnote.result_status", status));
            failed ||= ["failed", "uncertain", "blocked", "interrupted", "needs-input"].includes(
              status,
            );
          }
        }
        if (typeof result === "object" && result !== null && "quality" in result) {
          const quality = result.quality;
          if (
            typeof quality === "string" &&
            ["answered", "partial", "conflicting", "insufficient-evidence"].includes(quality)
          ) {
            attributes.push(text("voidnote.result_quality", quality));
          }
        }
        return result;
      } catch (error) {
        failed = true;
        attributes.push(text("error.type", errorType(error)));
        if (error instanceof SummaryOutputValidationError) {
          attributes.push(text("voidnote.validation.reason", error.reason));
        }
        if (error instanceof ZodError) {
          // Issue paths and messages can contain user-chosen keys or model text.
          // Only schema-defined codes and the issue count cross this boundary.
          attributes.push({
            key: "voidnote.validation.issue_count",
            value: { intValue: String(error.issues.length) },
          });
          attributes.push(
            text(
              "voidnote.validation.codes",
              [...new Set(error.issues.map((issue) => issue.code))].sort().join(","),
            ),
          );
        }
        if (error instanceof ResearchSourceError) {
          attributes.push(text("voidnote.source_error_code", error.code));
          if (error.httpStatus !== undefined) {
            attributes.push({
              key: "voidnote.source_http_status",
              value: { intValue: String(error.httpStatus) },
            });
          }
          if (error.contentTypeCategory !== undefined) {
            attributes.push(text("voidnote.source_content_type", error.contentTypeCategory));
          }
          if (error.framingReason !== undefined) {
            attributes.push(text("voidnote.source_framing_reason", error.framingReason));
          }
          if (error.responseByteCount !== undefined) {
            attributes.push({
              key: "voidnote.source_response_bytes",
              value: { intValue: String(error.responseByteCount) },
            });
          }
        }
        if (error instanceof WorkspaceError && workspaceErrorCodes.has(error.code)) {
          attributes.push(text("voidnote.error.domain_code", error.code));
        }
        attributes.push(...safeCauseAttributes(error));
        throw error;
      } finally {
        context.ended = true;
        span.setAttributes(
          Object.fromEntries(
            attributes.map((item) => [
              item.key,
              "stringValue" in item.value ? item.value.stringValue : Number(item.value.intValue),
            ]),
          ),
        );
        span.setAttribute("voidnote.outcome", failed ? "error" : "ok");
        span.setStatus({ code: failed ? 2 : 1 });
        span.end();
        if (!parent || parent.ended) await processor.forceFlush();
      }
    }),
  );
}

/** Instrument a port's methods without serializing inputs or changing its contract. */
export function tracedOperations<T extends object>(
  env: unknown,
  scope: Scope,
  prefix: string,
  port: T,
): T {
  return new Proxy(port, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function" || typeof key !== "string") return value;
      const name = `${prefix}.${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
      return (...args: unknown[]) =>
        executionTrace(env, scope, name, () => {
          const result: unknown = Reflect.apply(value, target, args);
          return Promise.resolve(result);
        });
    },
  });
}
