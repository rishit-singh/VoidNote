import { TraceFlags, type Context } from "@opentelemetry/api";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { PendingSpanProcessor } from "logfire";
import { telemetryLimits, type telemetryConfiguration } from "../config/telemetry";
import { captureSpan } from "./capture";
import { reportDiagnostic } from "./diagnostics";

type Target = NonNullable<ReturnType<typeof telemetryConfiguration>>;

/**
 * One bounded exporter for this invocation/span family. PendingSpanProcessor is
 * Logfire's supported placeholder protocol; completed spans never wait for a root.
 * No token hooks, retry loop, or isolate-wide queue.
 */
export function liveSpanProcessor(
  target: Target,
  select: (span: ReadableSpan) => ReadableSpan = (span) => span,
  include: (span: Span) => boolean = () => true,
): SpanProcessor {
  const queue: ReadableSpan[] = [];
  const accepted = new Set<string>();
  let count = 0;
  let exportedBytes = 0;
  let overflowReported = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending: Promise<void> | undefined;

  function failure(reason: string, httpStatus?: number) {
    reportDiagnostic({
      operation: "telemetry.export",
      outcome: "failed",
      details: { reason, ...(httpStatus === undefined ? {} : { httpStatus }) },
    });
  }

  async function drain(): Promise<void> {
    while (queue.length) {
      const batch = queue.splice(0, telemetryLimits.batchSpans);
      try {
        const body = JsonTraceSerializer.serializeRequest(batch);
        if (!body) continue;
        exportedBytes += body.byteLength;
        if (exportedBytes > telemetryLimits.exportBytes) {
          queue.length = 0;
          failure("export_byte_limit");
          return;
        }
        const response = await fetch(target.endpoint, {
          method: "POST",
          headers: { authorization: target.token, "content-type": "application/json" },
          body: new Uint8Array(body),
          signal: AbortSignal.timeout(telemetryLimits.timeoutMs),
        });
        void response.body?.cancel().catch(() => undefined);
        if (!response.ok) failure("http_error", response.status);
      } catch {
        failure("transport_error");
      }
    }
  }

  function flush(): Promise<void> {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!sending) {
      sending = drain().finally(() => {
        sending = undefined;
      });
    }
    return sending.then(() => (queue.length ? flush() : undefined));
  }

  function enqueue(span: ReadableSpan) {
    try {
      if (queue.length >= telemetryLimits.queueSpans) {
        if (!overflowReported) failure("queue_limit");
        overflowReported = true;
        return;
      }
      queue.push(captureSpan(select(span), target.token));
      if (!sending && timer === undefined) {
        // First pending placeholder is visible immediately. Subsequent work is batched.
        if (exportedBytes === 0 && span.attributes["logfire.span_type"] === "pending_span")
          void flush();
        else
          timer = setTimeout(() => {
            void flush();
          }, telemetryLimits.flushIntervalMs);
      }
    } catch {
      failure("capture_error");
    }
  }

  const pending = new PendingSpanProcessor({
    onStart() {},
    onEnd: enqueue,
    forceFlush: flush,
    shutdown: flush,
  });
  return {
    onStart(span: Span, parent: Context) {
      if (!include(span)) return;
      if (!(span.spanContext().traceFlags & TraceFlags.SAMPLED)) return;
      if (count++ >= telemetryLimits.spans) {
        if (!overflowReported) failure("span_limit");
        overflowReported = true;
        return;
      }
      accepted.add(span.spanContext().spanId);
      // Pending placeholders are useful for user-facing requests and long model/tool
      // operations. Short diagnostics are still delivered incrementally on completion.
      if (
        span.attributes["voidnote.operation"] !== "worker.fetch" &&
        !span.attributes["gen_ai.operation.name"]
      )
        return;
      try {
        pending.onStart(span, parent);
      } catch {
        failure("pending_error");
      }
    },
    onEnd(span) {
      if (accepted.delete(span.spanContext().spanId)) enqueue(span);
    },
    forceFlush: flush,
    shutdown: flush,
  };
}
