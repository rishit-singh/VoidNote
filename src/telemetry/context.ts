import { AsyncLocalStorage } from "node:async_hooks";
import {
  context,
  createContextKey,
  createTraceState,
  ROOT_CONTEXT,
  trace,
  type Context,
  type ContextManager,
} from "@opentelemetry/api";

export type TraceCarrier = { traceparent: string; tracestate?: string };

const probe = createContextKey("voidnote.context.probe");

/** The Worker SDK owns its manager. Standalone DO executions need the same API. */
export function ensureTraceContext(): void {
  if (
    context.with(context.active().setValue(probe, true), () => context.active().getValue(probe))
  ) {
    return;
  }
  const storage = new AsyncLocalStorage<Context>();
  const manager: ContextManager = {
    active: () => storage.getStore() ?? ROOT_CONTEXT,
    with(ctx, fn, thisArg, ...args) {
      return storage.run(ctx, () => fn.apply(thisArg, args));
    },
    bind<T>(ctx: Context, target: T): T {
      if (typeof target !== "function") return target;
      return function (this: unknown, ...args: unknown[]): unknown {
        return storage.run(ctx, (): unknown => Reflect.apply(target, this, args));
      } as T;
    },
    enable() {
      return this;
    },
    disable() {
      storage.disable();
      return this;
    },
  };
  context.setGlobalContextManager(manager);
}

function carrierContext(carrier: unknown): Context | undefined {
  if (typeof carrier !== "object" || carrier === null) return;
  const parent: unknown = Reflect.get(carrier, "traceparent");
  const state: unknown = Reflect.get(carrier, "tracestate");
  if (typeof parent !== "string") return;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-(00|01)$/.exec(parent);
  if (!match || /^0+$/.test(match[1]!) || /^0+$/.test(match[2]!)) return;
  if (state !== undefined && (typeof state !== "string" || state.length > 512)) return;
  const traceState = typeof state === "string" ? createTraceState(state) : undefined;
  // Reject invalid/partially parsed state instead of persisting malformed carriers.
  if (typeof state === "string" && traceState?.serialize() !== state) return;
  return trace.setSpanContext(context.active(), {
    traceId: match[1]!,
    spanId: match[2]!,
    traceFlags: Number.parseInt(match[3]!, 16),
    isRemote: true,
    ...(traceState ? { traceState } : {}),
  });
}

export function captureTraceContext(): TraceCarrier | undefined {
  const span = trace.getSpanContext(context.active());
  if (!span || !trace.isSpanContextValid(span)) return;
  const tracestate = span.traceState?.serialize();
  return {
    traceparent: `00-${span.traceId}-${span.spanId}-${span.traceFlags & 1 ? "01" : "00"}`,
    ...(tracestate ? { tracestate } : {}),
  };
}

export function withTraceContext<T>(carrier: unknown, work: () => T): T {
  ensureTraceContext();
  let restored: Context | undefined;
  try {
    restored = carrierContext(carrier);
  } catch {
    // Invalid persisted metadata is an intentional current-context fallback.
  }
  return restored ? context.with(restored, work) : work();
}
