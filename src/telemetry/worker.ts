import { instrument, type TraceConfig } from "@pydantic/otel-cf-workers";
import { telemetryConfiguration } from "../config/telemetry";
import { liveSpanProcessor } from "./live";

function configuration(env: unknown): TraceConfig {
  const config = telemetryConfiguration(env);
  const allowed = (key: string) =>
    ((key !== "voidnote.request.input" && key !== "voidnote.request.output") ||
      config?.captureContent === true) &&
    (key.startsWith("voidnote.") ||
      key.startsWith("logfire.") ||
      [
        "request.id",
        "http.request.method",
        "http.response.status_code",
        "http.route",
        "http.request.body.size",
        "http.response.body.size",
        "http.mime_type",
        "server.address",
        "url.scheme",
        "rpc.method",
        "error.type",
      ].includes(key));
  return {
    service: { name: "voidnote" },
    ...(config?.environment ? { environment: config.environment } : {}),
    spanProcessors: config
      ? [
          liveSpanProcessor(
            config,
            (span) => ({
              ...span,
              name:
                typeof span.attributes["voidnote.operation"] === "string"
                  ? String(span.attributes["voidnote.operation"])
                  : /^(?:fetchHandler|scheduledHandler|Durable Object RPC|Durable Object Fetch|waitUntil)\b/.test(
                        span.name,
                      )
                    ? span.name.split("?")[0]!
                    : "worker.internal",
              duration: span.duration,
              spanContext: () => span.spanContext(),
              links: span.links.map((link) => ({
                ...link,
                attributes: Object.fromEntries(
                  Object.entries(link.attributes ?? {}).filter(([key]) => allowed(key)),
                ),
              })),
              // Keep the ancestry, including framework spans, without framework payloads.
              attributes: Object.fromEntries(
                Object.entries(span.attributes).filter(([key]) => allowed(key)),
              ),
            }),
            (span) => typeof span.attributes["voidnote.operation"] === "string",
          ),
        ]
      : [{ onStart() {}, onEnd() {}, forceFlush: async () => {}, shutdown: async () => {} }],
    sampling: { headSampler: { ratio: config ? 1 : 0, acceptRemote: true } },
    instrumentation: { instrumentGlobalFetch: false, instrumentGlobalCache: false },
    handlers: { fetch: { acceptTraceContext: false } },
  };
}

/** One Worker global provider; per-invocation processors are drained by waitUntil. */
export function instrumentWorker<Env>(handler: ExportedHandler<Env>): ExportedHandler<Env> {
  return instrument({ ...handler }, configuration);
}
