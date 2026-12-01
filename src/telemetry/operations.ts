import {
  context,
  createContextKey,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Span,
} from "@opentelemetry/api";
import { captureAttributes } from "./capture";
import { errorMetadata, reportDiagnostic } from "./diagnostics";

// Next may insert unexported spans between the Worker and a procedure. Keep
// the owning application span in the async OTel context across those layers.
const applicationSpan = createContextKey("voidnote.application.operation");

/** Call after validation; objects are bounded JSON, scalar types stay typed. */
export function enrichOperation(attributes: Record<string, unknown>): void {
  try {
    const span = trace.getActiveSpan();
    if (span?.isRecording()) span.setAttributes(captureAttributes(attributes));
  } catch {
    reportDiagnostic({
      operation: "telemetry.capture",
      outcome: "failed",
      details: { reason: "attribute_error" },
    });
  }
}

/** Names originate in registered application handlers, never raw request URLs. */
export async function traceOperation<T>(name: string, work: () => Promise<T>): Promise<T> {
  let span: Span;
  try {
    const active = context.active();
    const retainedParent = active.getValue(applicationSpan) as Span | undefined;
    const parent =
      name === "worker.fetch"
        ? ROOT_CONTEXT
        : name.startsWith("trpc.") && retainedParent
          ? trace.setSpan(active, retainedParent)
          : active;
    span = trace
      .getTracer("voidnote")
      .startSpan(name, { attributes: { "voidnote.operation": name } }, parent);
  } catch {
    return work();
  }
  try {
    const result = await context.with(
      trace.setSpan(context.active().setValue(applicationSpan, span), span),
      work,
    );
    try {
      if (result instanceof Response) {
        span.setAttribute("http.response.status_code", result.status);
        if (result.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      }
    } catch {
      // Instrumentation must preserve the response.
    }
    return result;
  } catch (error) {
    try {
      span.setStatus({ code: SpanStatusCode.ERROR });
      const metadata = errorMetadata(error);
      span.setAttributes(
        captureAttributes({
          "voidnote.error.code": metadata.errorCode,
          "voidnote.error.causes": metadata.errorCauses,
        }),
      );
    } catch {
      // Preserve the domain error even if the telemetry provider fails.
    }
    throw error;
  } finally {
    try {
      span.end();
    } catch {
      // Export failures must not turn completed mutations into retries.
    }
  }
}
