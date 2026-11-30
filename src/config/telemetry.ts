export const telemetryLimits = {
  spans: 256,
  attributes: 96,
  fieldBytes: 32 * 1024,
  spanBytes: 256 * 1024,
  exportBytes: 8 * 1024 * 1024,
  queueSpans: 512,
  batchSpans: 32,
  flushIntervalMs: 250,
  timeoutMs: 1_500,
} as const;

export function telemetryConfiguration(env: unknown) {
  if (typeof env !== "object" || env === null) {
    return;
  }

  const token: unknown = Reflect.get(env, "LOGFIRE_TOKEN");
  const base: unknown = Reflect.get(env, "LOGFIRE_BASE_URL");
  const environment: unknown = Reflect.get(env, "LOGFIRE_ENVIRONMENT");
  if (typeof token !== "string" || !token.trim() || typeof base !== "string") {
    return;
  }

  try {
    const url = new URL(base);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      return;
    }

    return {
      token: token.trim(),
      endpoint: new URL("/v1/traces", url).href,
      captureContent: Reflect.get(env, "LOGFIRE_CAPTURE_CONTENT") === "true",
      ...(typeof environment === "string" &&
      ["development", "staging", "production"].includes(environment)
        ? { environment }
        : {}),
    };
  } catch {
    return;
  }
}
