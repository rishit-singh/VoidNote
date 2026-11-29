import { OpenTelemetry } from "@ai-sdk/otel";
import { context, trace, type Tracer } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  AlwaysOnSampler,
  BasicTracerProvider,
  ParentBasedSampler,
} from "@opentelemetry/sdk-trace-base";
import type { TelemetryOptions } from "ai";
import { telemetryConfiguration, telemetryLimits } from "../config/telemetry";
import { ensureTraceContext, withTraceContext, type TraceCarrier } from "./context";
import { reportDiagnostic } from "./diagnostics";
import { liveSpanProcessor } from "./live";

type AgentScope = {
  workspaceId: string;
  threadId?: string;
  turnId?: string;
  jobId?: string;
  runId?: string;
  agentName: string;
  traceContext?: TraceCarrier | undefined;
};

/** Official GenAI lifecycle owns model/tool spans; application spans remain ordinary operations. */
export function createAgentTelemetry(
  env: unknown,
  scope: AgentScope,
): { options: TelemetryOptions; flush: () => Promise<void> } | undefined {
  try {
    const config = telemetryConfiguration(env);
    if (!config) return;
    ensureTraceContext();
    const parent = withTraceContext(scope.traceContext, () => context.active());
    const processor = liveSpanProcessor(config, (span) => ({
      ...span,
      attributes: Object.fromEntries(
        Object.entries(span.attributes).filter(
          ([key]) =>
            /^(?:gen_ai\.|voidnote\.|logfire\.(?:span_type|pending_span_real_parent)|error\.type$)/.test(
              key,
            ) &&
            (config.captureContent ||
              !/(?:messages|instructions|definitions|arguments|tool\.call\.result)/.test(key)),
        ),
      ),
      duration: span.duration,
      spanContext: () => span.spanContext(),
    }));
    const provider = new BasicTracerProvider({
      resource: resourceFromAttributes({
        "service.name": "voidnote",
        ...(config.environment ? { "deployment.environment.name": config.environment } : {}),
      }),
      sampler: new ParentBasedSampler({ root: new AlwaysOnSampler() }),
      spanProcessors: [processor],
      spanLimits: {
        attributeCountLimit: telemetryLimits.attributes,
        attributeValueLengthLimit: telemetryLimits.fieldBytes * 2,
      },
    });
    const base = provider.getTracer("voidnote.agent");
    // The official integration sometimes supplies ROOT_CONTEXT explicitly.
    // Preserve its real child contexts, but parent its root to the accepted carrier.
    const tracer: Tracer = {
      startSpan(name, options, explicit) {
        const active = explicit ?? context.active();
        return base.startSpan(
          name,
          options,
          trace.isSpanContextValid(
            trace.getSpanContext(active) ?? { traceId: "", spanId: "", traceFlags: 0 },
          )
            ? active
            : parent,
        );
      },
      startActiveSpan: base.startActiveSpan.bind(base),
    };
    const identifiers = {
      "gen_ai.agent.name": scope.agentName,
      "voidnote.workspace_id": scope.workspaceId,
      ...(scope.threadId
        ? { "gen_ai.conversation.id": scope.threadId, "voidnote.thread_id": scope.threadId }
        : {}),
      ...(scope.turnId ? { "voidnote.turn_id": scope.turnId } : {}),
      ...(scope.jobId ? { "voidnote.job_id": scope.jobId } : {}),
      ...(scope.runId ? { "voidnote.run_id": scope.runId } : {}),
    };
    const integration = new OpenTelemetry({
      tracer,
      agentSpanName: "functionId",
      enrichSpan: () => identifiers,
    });
    // Only observers are isolated. Official model/tool execution wrappers retain
    // their domain exceptions and install real OTel context around application work.
    for (const name of Object.getOwnPropertyNames(OpenTelemetry.prototype)) {
      if (!/^(?:on[A-Z]|experimental_on[A-Z])/.test(name)) continue;
      const callback: unknown = Reflect.get(integration, name);
      if (typeof callback !== "function") continue;
      Reflect.set(integration, name, async (...args: unknown[]) => {
        try {
          const result: unknown = await context.with(parent, (): unknown =>
            Reflect.apply(callback, integration, args),
          );
          return result;
        } catch {
          reportDiagnostic({
            operation: "agent.telemetry",
            outcome: "failed",
            scope,
            details: { reason: "observer_error" },
          });
        }
      });
    }
    return {
      options: {
        functionId: scope.agentName,
        integrations: [integration],
        recordInputs: config.captureContent,
        recordOutputs: config.captureContent,
      },
      flush: () => processor.forceFlush(),
    };
  } catch {
    reportDiagnostic({
      operation: "agent.telemetry",
      outcome: "failed",
      scope,
      details: { reason: "initialization_error" },
    });
    return;
  }
}
