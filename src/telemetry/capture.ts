import { SpanStatusCode, type Attributes } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { telemetryLimits } from "../config/telemetry";

const REDACTED = "[redacted]";
const TRUNCATED = "[truncated]";
const sensitive =
  /(?:authorization|cookie|password|passwd|secret|credential|apikey|accesstoken|refreshtoken|idtoken|ticket|outputlease|signature|signedurl|base64|binary|buffer|blob|audiodata|imagedata)|^(?:token|headers|bytes)$/i;
const encoder = new TextEncoder();

function redactText(value: string, token: string): string {
  return (token ? value.split(token).join(REDACTED) : value)
    .replace(/data:[^\s"'<>]+/gi, REDACTED)
    .replace(/\bBearer\s+[a-zA-Z0-9._~+/-]+=*/gi, `Bearer ${REDACTED}`)
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization|(?:output[_-]?)?lease[_-]?ticket)\s*["']?\s*[:=]\s*["']?[^"'\s,;}]+/gi,
      `$1=${REDACTED}`,
    )
    .replace(/https?:\/\/[^\s"'<>]+/gi, (text) => {
      try {
        const url = new URL(text);
        url.username = "";
        url.password = "";
        url.search = "";
        url.hash = "";
        return url.href;
      } catch {
        return REDACTED;
      }
    });
}

/** JSON stays useful, but recursion, entries, bytes and secret-bearing fields are bounded. */
export function captureAttributes(input: Record<string, unknown>, token = ""): Attributes {
  const attributes: Attributes = {};
  let truncated = false;
  let nodes = 0;
  const clean = (value: unknown, depth = 0): unknown => {
    if (++nodes > 4096 || depth > 12) {
      truncated = true;
      return TRUNCATED;
    }
    if (typeof value === "string") {
      if (value.length > telemetryLimits.fieldBytes) {
        truncated = true;
        return TRUNCATED;
      }
      if (/^\s*[[{]/.test(value)) {
        try {
          return JSON.stringify(clean(JSON.parse(value), depth + 1));
        } catch {
          // Non-JSON prose is retained with text redaction.
        }
      }
      return redactText(value, token);
    }
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
    if (typeof value !== "object") return undefined;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob) {
      return REDACTED;
    }
    if (Array.isArray(value)) {
      const result = value.slice(0, 128).map((item) => clean(item, depth + 1));
      if (value.length > 128) {
        truncated = true;
        result.push(TRUNCATED);
      }
      return result;
    }
    const record = value as Record<string, unknown>;
    if (
      ["blob", "audio", "image", "file", "image_url", "input_audio"].includes(String(record.type))
    ) {
      return { type: record.type, content: REDACTED };
    }
    const result: Record<string, unknown> = {};
    const keys = Object.keys(record);
    for (const key of keys.slice(0, 128)) {
      Object.defineProperty(result, key, {
        enumerable: true,
        value: sensitive.test(key.replace(/[-_.]/g, "")) ? REDACTED : clean(record[key], depth + 1),
      });
    }
    if (keys.length > 128) {
      truncated = true;
      result.__telemetry_omitted_keys = keys.length - 128;
    }
    return result;
  };
  let bytes = 0;
  for (const [key, value] of Object.entries(input).slice(0, telemetryLimits.attributes)) {
    if (key.length > 128 || sensitive.test(key.replace(/[-_.]/g, ""))) continue;
    const sanitized = clean(value);
    const retained = typeof sanitized === "object" ? JSON.stringify(sanitized) : sanitized;
    if (
      typeof retained !== "string" &&
      typeof retained !== "number" &&
      typeof retained !== "boolean"
    )
      continue;
    const size = encoder.encode(String(retained)).byteLength;
    if (size > telemetryLimits.fieldBytes || bytes + size > telemetryLimits.spanBytes) {
      attributes[key] = JSON.stringify(TRUNCATED);
      truncated = true;
    } else {
      attributes[key] = retained;
      bytes += size;
    }
  }
  if (Object.keys(input).length > telemetryLimits.attributes) truncated = true;
  if (truncated) attributes["voidnote.telemetry.truncated"] = true;
  return attributes;
}

export function captureSpan(span: ReadableSpan, token: string): ReadableSpan {
  const attributes = captureAttributes(span.attributes, token);
  if (span.status.code === SpanStatusCode.ERROR) {
    const category =
      span.attributes["error.type"] ??
      span.events.find((event) => event.name === "exception")?.attributes?.["exception.type"];
    attributes["error.type"] =
      typeof category === "string" &&
      /^(?:[A-Za-z_][A-Za-z0-9_.]{0,58}Error|Error|_OTHER)$/.test(category)
        ? category
        : "Error";
  }
  return {
    ...span,
    name: redactText(span.name, token).slice(0, 256),
    attributes,
    events: [],
    links: span.links.slice(0, 16).map((link) => ({
      context: link.context,
      attributes: captureAttributes(link.attributes ?? {}, token),
    })),
    status: { code: span.status.code },
    duration: span.duration,
    spanContext: () => span.spanContext(),
  };
}
