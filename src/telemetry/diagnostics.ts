/** Local, privacy-bounded diagnostics. Deliberately has no telemetry SDK dependency. */
export type DiagnosticInput = {
  operation: string;
  outcome: "failed" | "retry" | "deferred" | "skipped";
  error?: unknown;
  scope?: Partial<
    Record<
      | "workspaceId"
      | "runId"
      | "jobId"
      | "operationId"
      | "requestId"
      | "turnId"
      | "deliveryId"
      | "noteId",
      string | undefined
    >
  >;
  details?: {
    stage?: string;
    reason?: string | undefined;
    measured?: number | undefined;
    limit?: number | undefined;
    provider?: string;
    httpStatus?: number;
    providerRequestId?: string;
    attempt?: number;
    elapsedMs?: number;
  };
};

const SAFE_CATEGORY = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const SAFE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_CAUSES = 4;
const ID_KEYS = [
  "workspaceId",
  "runId",
  "jobId",
  "operationId",
  "requestId",
  "turnId",
  "deliveryId",
  "noteId",
] as const;

function category(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_CATEGORY.test(value) ? value : undefined;
}

function safeCode(value: unknown): string | number | undefined {
  if (typeof value === "string" && (SAFE_CATEGORY.test(value) || /^[0-9A-Z]{5}$/.test(value)))
    return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= 999_999) {
    return value;
  }
  return undefined;
}

export function errorMetadata(error: unknown): Record<string, unknown> {
  try {
    if (typeof error !== "object" || error === null) {
      return typeof error === "string" ? { errorCategory: "Error" } : {};
    }
    const name = category(Reflect.get(error, "name"));
    const code = safeCode(Reflect.get(error, "code"));
    const seen = new Set<object>([error]);
    const causes: Array<{ category?: string; code?: string | number }> = [];
    let current: object = error;
    for (let depth = 0; depth < MAX_CAUSES; depth += 1) {
      const cause: unknown = Reflect.get(current, "cause");
      if (typeof cause !== "object" || cause === null || seen.has(cause)) break;
      seen.add(cause);
      const causeCategory = category(Reflect.get(cause, "name"));
      const causeCode = safeCode(Reflect.get(cause, "code"));
      if (causeCategory || causeCode !== undefined) {
        causes.push({
          ...(causeCategory ? { category: causeCategory } : {}),
          ...(causeCode !== undefined ? { code: causeCode } : {}),
        });
      }
      current = cause;
    }
    return {
      ...(name ? { errorCategory: name } : {}),
      ...(code !== undefined ? { errorCode: code } : {}),
      ...(causes.length ? { errorCauses: causes } : {}),
    };
  } catch {
    return {};
  }
}

/** Best-effort console reporting; never inspect messages, payloads, or URLs. */
export function reportDiagnostic(input: DiagnosticInput): void {
  try {
    const operation = category(input.operation);
    if (!operation) return;
    const scope = Object.fromEntries(
      ID_KEYS.flatMap((key) => {
        const value = input.scope?.[key];
        return typeof value === "string" && SAFE_ID.test(value) ? [[key, value]] : [];
      }),
    );
    const details = input.details ?? {};
    const record = {
      diagnostic: true,
      operation,
      outcome: input.outcome,
      ...errorMetadata(input.error),
      ...(Object.keys(scope).length ? { scope } : {}),
      ...(category(details.stage) ? { stage: details.stage } : {}),
      ...(category(details.reason) ? { reason: details.reason } : {}),
      ...(Number.isSafeInteger(details.measured) && details.measured! >= 0
        ? { measured: details.measured }
        : {}),
      ...(Number.isSafeInteger(details.limit) && details.limit! >= 0
        ? { limit: details.limit }
        : {}),
      ...(category(details.provider) ? { provider: details.provider } : {}),
      ...(typeof details.providerRequestId === "string" && SAFE_ID.test(details.providerRequestId)
        ? { providerRequestId: details.providerRequestId }
        : {}),
      ...(Number.isInteger(details.httpStatus) &&
      details.httpStatus! >= 100 &&
      details.httpStatus! <= 599
        ? { httpStatus: details.httpStatus }
        : {}),
      ...(Number.isSafeInteger(details.attempt) && details.attempt! >= 0
        ? { attempt: details.attempt }
        : {}),
      ...(Number.isFinite(details.elapsedMs) &&
      details.elapsedMs! >= 0 &&
      details.elapsedMs! <= 86_400_000
        ? { elapsedMs: details.elapsedMs }
        : {}),
    };
    const logger =
      input.outcome === "failed"
        ? console.error
        : input.outcome === "retry"
          ? console.warn
          : console.info;
    logger.call(console, "[voidnote:diagnostic]", record);
  } catch {
    // Diagnostics must never affect application or telemetry work.
  }
}
