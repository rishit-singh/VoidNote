import {
  ASSISTANT_OUTPUT_LEASE_MS,
  ASSISTANT_OUTPUT_POLICY,
  ASSISTANT_OUTPUT_PROTOCOL,
  ASSISTANT_OUTPUT_PROTOCOL_V1,
  ASSISTANT_OUTPUT_PROTOCOL_V2,
  assistantOutputAckSchema,
  assistantOutputFrameSchema,
  assistantOutputReauthSchema,
  assistantOutputResumeSchema,
  assistantOutputScopeSchema,
  assistantOutputThreadScopeSchema,
  assistantOutputV2FrameSchema,
} from "../contracts/assistant";
import { WorkspaceError } from "../contracts/workspace";
import { reportDiagnostic } from "../telemetry/diagnostics";
import { assistantAgentName } from "./assistant";

const MAX_FRAME_BYTES = 512_000;
const MAX_LEASE_OUTPUT_BYTES = 2_000_000;

/** A bounded read-only bridge, never the native Agent router or submission API. */
export async function assistantOutputResponse(
  request: Request,
  env: Pick<Cloudflare.Env, "ASSISTANT_AGENT" | "APP_URL">,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return new Response("WebSocket upgrade required.", { status: 426 });
  }

  let appOrigin: string;

  try {
    appOrigin = new URL(env.APP_URL).origin;
  } catch (error) {
    reportDiagnostic({
      operation: "assistant.output.websocket",
      outcome: "failed",
      error,
      details: { stage: "app_origin" },
    });

    return new Response("Output subscription unavailable.", { status: 503 });
  }

  if (
    request.headers.get("origin") !== appOrigin ||
    request.headers.get("origin") !== url.origin ||
    request.headers.get("sec-fetch-site") === "cross-site"
  ) {
    return new Response("Request not allowed.", { status: 403 });
  }

  const params = Object.fromEntries(url.searchParams);
  const protocols = request.headers
    .get("sec-websocket-protocol")
    ?.split(",")
    .map((part) => part.trim());
  const ticket = protocols?.[1];
  const version = protocols?.[0];
  const isLegacy = version === ASSISTANT_OUTPUT_PROTOCOL_V1;
  const isV2 = version === ASSISTANT_OUTPUT_PROTOCOL_V2;
  const legacyScope = isLegacy ? assistantOutputScopeSchema.safeParse(params) : null;
  const threadScope = isV2 ? assistantOutputThreadScopeSchema.safeParse(params) : null;
  const scope = legacyScope?.success
    ? legacyScope.data
    : threadScope?.success
      ? threadScope.data
      : null;

  if (
    !scope ||
    protocols?.length !== 2 ||
    (!isLegacy && !isV2) ||
    !ticket ||
    !/^[a-f0-9]{64}$/.test(ticket)
  ) {
    return new Response("Invalid output subscription.", { status: 400 });
  }

  let stream: ReadableStream<Uint8Array>;
  let connectionId: string | null = null;
  const agent = env.ASSISTANT_AGENT.get(env.ASSISTANT_AGENT.idFromName(assistantAgentName(scope)));

  try {
    if (isLegacy && legacyScope?.success) {
      stream = await agent.openAcceptedTurnOutput({ ...legacyScope.data, ticket });
    } else if (threadScope?.success) {
      connectionId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      stream = await agent.openAcceptedThreadOutput({
        ...threadScope.data,
        ticket,
        connectionId,
      });
    } else {
      return new Response("Invalid output subscription.", { status: 400 });
    }
  } catch (error) {
    const expected =
      error instanceof WorkspaceError &&
      ["forbidden", "not_found", "conflict"].includes(error.code);
    if (!expected) {
      reportDiagnostic({
        operation: "assistant.output.websocket",
        outcome: "failed",
        error,
        scope: {
          workspaceId: scope.workspaceId,
          ...(legacyScope?.success ? { turnId: legacyScope.data.turnId } : {}),
        },
        details: { stage: "open" },
      });
    }

    // Preserve the existing fail-closed response; reporting distinguishes an
    // unexpected runtime failure without exposing the ticket or conversation.
    return new Response("Output subscription unavailable.", { status: 403 });
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  const reader = stream.getReader();

  server.accept();

  let closed = false;
  let readerCancellation: Promise<void> | undefined;
  const stop = (code: number) => {
    if (closed) {
      return;
    }

    closed = true;
    server.close(code, "Output subscription closed.");
    readerCancellation = reader.cancel().catch((error: unknown) => {
      reportDiagnostic({
        operation: "assistant.output.websocket",
        outcome: "deferred",
        error,
        scope: {
          workspaceId: scope.workspaceId,
          ...(legacyScope?.success ? { turnId: legacyScope.data.turnId } : {}),
        },
        details: { stage: "reader_cancel" },
      });
    });
  };

  server.addEventListener("message", (event) => {
    if (!isV2 || typeof event.data !== "string" || !connectionId) {
      stop(1008);
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(event.data) as unknown;
    } catch {
      stop(1008);
      return;
    }
    const ack = assistantOutputAckSchema.safeParse(value);
    if (ack.success && ack.data.connectionId === connectionId) {
      void agent.acknowledgeThreadOutput(ack.data).catch(() => stop(1008));
      return;
    }
    const reauth = assistantOutputReauthSchema.safeParse(value);
    if (reauth.success && reauth.data.connectionId === connectionId) {
      void agent
        .reauthorizeThreadOutput({
          workspaceId: scope.workspaceId,
          threadId: scope.threadId,
          connectionId,
          ticket: reauth.data.ticket,
        })
        .catch(() => stop(1008));
      return;
    }
    const resume = assistantOutputResumeSchema.safeParse(value);
    if (resume.success && resume.data.connectionId === connectionId) {
      void agent.resetThreadOutput(connectionId).catch(() => stop(1008));
      return;
    }
    stop(1008);
  });
  server.addEventListener("close", () => stop(1000));
  server.addEventListener("error", () => stop(1011));
  const deadline = isLegacy ? setTimeout(() => stop(1000), ASSISTANT_OUTPUT_LEASE_MS) : null;

  ctx.waitUntil(
    (async () => {
      const decoder = new TextDecoder();
      let pending = "";
      let sentBytes = 0;

      try {
        for (;;) {
          const chunk = await reader.read();

          if (chunk.done || closed) {
            break;
          }

          if (
            chunk.value.byteLength >
            (isV2 ? ASSISTANT_OUTPUT_POLICY.maxFrameBytes : MAX_FRAME_BYTES)
          ) {
            throw new Error("Oversized output frame");
          }

          pending += decoder.decode(chunk.value, { stream: true });

          if (
            new TextEncoder().encode(pending).byteLength >
            (isV2 ? ASSISTANT_OUTPUT_POLICY.maxFrameBytes : MAX_FRAME_BYTES)
          ) {
            throw new Error("Oversized output frame");
          }

          let boundary: number;

          while ((boundary = pending.indexOf("\n")) !== -1) {
            const line = pending.slice(0, boundary);
            pending = pending.slice(boundary + 1);

            if (!line) {
              continue;
            }

            const frame = isV2
              ? assistantOutputV2FrameSchema.parse(JSON.parse(line))
              : assistantOutputFrameSchema.parse(JSON.parse(line));
            if (closed || (!isV2 && frame.turnId !== legacyScope?.data.turnId)) {
              throw new Error("Output scope changed");
            }

            const encoded = JSON.stringify(frame);
            sentBytes += new TextEncoder().encode(encoded).byteLength;

            if (!isV2 && sentBytes > MAX_LEASE_OUTPUT_BYTES) {
              throw new Error("Output subscription byte limit reached");
            }

            server.send(encoded);

            if (!isV2 && frame.type === "terminal") {
              return;
            }
          }
        }
      } catch (error) {
        if (!closed) {
          reportDiagnostic({
            operation: "assistant.output.websocket",
            outcome: "failed",
            error,
            scope: {
              workspaceId: scope.workspaceId,
              ...(legacyScope?.success ? { turnId: legacyScope.data.turnId } : {}),
            },
            details: { stage: "stream" },
          });
        }

        stop(1011);
      } finally {
        if (deadline) clearTimeout(deadline);
        stop(1000);
        await (readerCancellation ??
          reader.cancel().catch((error: unknown) => {
            reportDiagnostic({
              operation: "assistant.output.websocket",
              outcome: "deferred",
              error,
              scope: {
                workspaceId: scope.workspaceId,
                ...(legacyScope?.success ? { turnId: legacyScope.data.turnId } : {}),
              },
              details: { stage: "reader_cancel" },
            });
          }));
        reader.releaseLock();
      }
    })(),
  );

  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: {
      "Sec-WebSocket-Protocol": isV2 ? ASSISTANT_OUTPUT_PROTOCOL_V2 : ASSISTANT_OUTPUT_PROTOCOL,
      "Cache-Control": "private, no-store",
    },
  });
}
