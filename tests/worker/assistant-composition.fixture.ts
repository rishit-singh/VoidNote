import { AssistantAgent } from "../../src/ai/assistant-runtime";
import { assistantAgentName } from "../../src/ai/assistant";
import { instrumentWorker } from "../../src/telemetry/worker";
import { assistantPolicySchema } from "../../src/config/assistant";
import { createAssistantThreadOutputLease } from "../../src/server/assistant";
import { assistantOutputResponse } from "../../src/ai/assistant-output";

export { AssistantAgent };

export default instrumentWorker<Cloudflare.Env>({
  async fetch(request, env, ctx) {
    Reflect.set(globalThis, Symbol.for("__cloudflare-context__"), { env, ctx });
    const url = new URL(request.url);
    if (url.pathname === "/api/assistant/output") {
      return assistantOutputResponse(request, env, ctx);
    }
    const scope = {
      workspaceId: url.searchParams.get("workspaceId")!,
      threadId: url.searchParams.get("threadId")!,
      actorId: url.searchParams.get("actorId")!,
    };
    const agent = env.ASSISTANT_AGENT.get(
      env.ASSISTANT_AGENT.idFromName(assistantAgentName(scope)),
    );
    try {
      if (url.pathname === "/active") {
        await agent.setState({
          version: 1,
          scope,
          active: {
            turnId: url.searchParams.get("turnId")!,
            policy: assistantPolicySchema.parse({
              version: "assistant-v1",
              skillVersion: "assistant-skills-v1",
              model: "@cf/fixture/local-only",
              budgetId: crypto.randomUUID(),
              rateVersionId: crypto.randomUUID(),
            }),
            begun: true,
            requestId: null,
            modelRequestId: null,
            requestedSteps: [],
            toolCalls: 0,
            tools: [],
            cancelled: false,
            pending: null,
          },
        });
      }
      return Response.json(
        await createAssistantThreadOutputLease(
          { id: scope.actorId, email: null },
          { workspaceId: scope.workspaceId, threadId: scope.threadId },
        ),
      );
    } catch (error) {
      return Response.json(
        {
          error: error instanceof Error ? error.stack : String(error),
          cause: error instanceof Error && error.cause instanceof Error ? error.cause.stack : null,
        },
        { status: 500 },
      );
    }
  },
});
