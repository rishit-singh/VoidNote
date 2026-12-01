import "server-only";

import { getCloudflareContext } from "@opennextjs/cloudflare";

import { readAssistantPolicy, usesNativeAssistantAdmission } from "@/config/assistant";
import type { AssistantOutputScope, AssistantOutputThreadScope } from "@/contracts/assistant";
import { type Principal, WorkspaceError } from "@/contracts/workspace";
import { captureTraceContext } from "@/telemetry/context";
import { reportDiagnostic } from "@/telemetry/diagnostics";
import { enrichOperation } from "@/telemetry/operations";

export function createAssistantOutputLease(principal: Principal, scope: AssistantOutputScope) {
  const { env } = getCloudflareContext();

  const agent = env.ASSISTANT_AGENT.get(
    env.ASSISTANT_AGENT.idFromName(`assistant-${scope.workspaceId}-${scope.threadId}`),
  );

  return agent.createOutputLease({ ...scope, actorId: principal.id });
}

export function createAssistantThreadOutputLease(
  principal: Principal,
  scope: AssistantOutputThreadScope,
) {
  const { env } = getCloudflareContext();

  const agent = env.ASSISTANT_AGENT.get(
    env.ASSISTANT_AGENT.idFromName(`assistant-${scope.workspaceId}-${scope.threadId}`),
  );

  return agent.createThreadOutputLease({ ...scope, actorId: principal.id });
}

export function assistantPolicy() {
  return readAssistantPolicy(getCloudflareContext().env);
}

export function nativeAssistantAdmissionEnabled() {
  return usesNativeAssistantAdmission(getCloudflareContext().env);
}

export function assistantAgent(scope: { workspaceId: string; threadId: string }) {
  const { env } = getCloudflareContext();

  return env.ASSISTANT_AGENT.get(
    env.ASSISTANT_AGENT.idFromName(`assistant-${scope.workspaceId}-${scope.threadId}`),
  );
}

export async function acceptAssistantTurn(
  principal: Principal,
  input: {
    workspaceId: string;
    threadId: string;
    turnId: string;
    text: string;
    acceptance?: "durable-v1" | undefined;
  },
) {
  const result = await assistantAgent(input).admitAssistantTurn({
    ...input,
    actorId: principal.id,
    policy: assistantPolicy(),
    traceContext: captureTraceContext() ?? null,
    // Older clients cancel by turn ID alone, which needs the SQL projection.
    // Both generations use the same DO writer and exact command identity.
    waitForProjection: input.acceptance !== "durable-v1",
  });

  enrichOperation({
    "voidnote.admission.mode": "durable-v1",
    "voidnote.admission.outcome": result.ok
      ? result.receipt.replayed
        ? "replayed"
        : "accepted"
      : result.code === "conflict"
        ? "busy"
        : "rejected",
  });

  if (!result.ok) {
    throw new WorkspaceError(result.code, result.message);
  }

  return result.receipt;
}

export function notifyAssistantTurn(
  workspaceId: string,
  threadId: string,
  turnId: string,
  cancel = false,
) {
  const { env, ctx } = getCloudflareContext();

  const work = Promise.resolve().then(async () => {
    const agent = env.ASSISTANT_AGENT.get(
      env.ASSISTANT_AGENT.idFromName(`assistant-${workspaceId}-${threadId}`),
    );

    if (cancel) {
      await agent.cancelTurn({ workspaceId, turnId });
    } else {
      await agent.startTurn({ workspaceId, turnId });
    }
  });

  ctx.waitUntil(
    work.catch((error: unknown) => {
      reportDiagnostic({
        operation: "assistant.runtime_notification",
        outcome: "deferred",
        error,
        scope: { workspaceId, turnId },
        details: { stage: cancel ? "cancel" : "start" },
      });
    }),
  );
}
