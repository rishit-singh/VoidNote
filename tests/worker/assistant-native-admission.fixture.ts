import { z } from "zod";
import type { ChatResponseResult, ThinkSubmissionInspection } from "@cloudflare/think";

import { assistantAgentName } from "../../src/ai/assistant/agent";
import type { AssistantServices } from "../../src/ai/assistant/services";
import {
  AdmissionExportRejectedError,
  assistantRejectedAdmissionSchema,
} from "../../src/contracts/assistant/admission";
import { WorkspaceError } from "../../src/contracts/workspace";
import { AssistantAgent as RuntimeFixture } from "./assistant-runtime.fixture";

async function invoke<T>(operation: string, args: unknown[]): Promise<T> {
  const response = await fetch(`https://assistant-service.test/${operation}`, {
    method: "POST",
    body: JSON.stringify(args),
  });
  if (!response.ok) {
    const rejection = response.headers.get("x-fixture-admission-rejection");
    if (rejection) {
      throw new AdmissionExportRejectedError(
        assistantRejectedAdmissionSchema.shape.reason.parse(rejection),
      );
    }
    const workspaceCode = response.headers.get("x-fixture-workspace-code");
    if (workspaceCode) {
      throw new WorkspaceError(
        z.enum(["forbidden", "command_reused"]).parse(workspaceCode),
        "Fixture command rejected.",
      );
    }
    if (response.status === 403) {
      throw new WorkspaceError("forbidden", "Fixture authorization revoked.");
    }

    throw new Error(`Fixture ${operation} unavailable.`);
  }

  return response.json<T>();
}

/** Real Think queue, SQLite state, lifecycle, output and agent admission.
 * Only application service ports and provider transport are controlled.
 */
export class AssistantAgent extends RuntimeFixture {
  readonly instanceId = crypto.randomUUID();
  #skipTerminalHooks = Reflect.get(this.env, "FIXTURE_SKIP_TERMINAL_HOOKS") === "true";
  #skippedTerminalHooks = 0;
  #contextSnapshotWaiters: Array<PromiseWithResolvers<void>> = [];
  #observingContextWrites = false;

  armContextSnapshotFixture(): void {
    this.#contextSnapshotWaiters.push(Promise.withResolvers<void>());
    this.#observeContextWrites();
  }

  async waitForContextSnapshotFixture(): Promise<unknown> {
    const waiter = this.#contextSnapshotWaiters[0];
    if (!waiter) throw new Error("Thread context snapshot waiter is not armed.");
    await waiter.promise;
    this.#contextSnapshotWaiters.shift();

    return this.ctx.storage.get<unknown>("assistant-thread-context:v1");
  }

  #observeContextWrites() {
    if (this.#observingContextWrites) return;
    this.#observingContextWrites = true;
    const storage = this.ctx.storage;
    const originalPut = storage.put.bind(storage);

    Reflect.set(storage, "put", async (key: string | Record<string, unknown>, value?: unknown) => {
      const result =
        typeof key === "string" ? await originalPut(key, value) : await originalPut(key);
      const snapshotKey =
        typeof key === "string"
          ? key
          : Object.keys(key).find((entry) => entry === "assistant-thread-context:v1");
      if (snapshotKey === "assistant-thread-context:v1") {
        this.#contextSnapshotWaiters[0]?.resolve();
      }

      return result;
    });
  }

  override async onChatResponse(result: ChatResponseResult): Promise<void> {
    if (this.#skipTerminalHooks) {
      this.#skippedTerminalHooks++;
      return;
    }
    await super.onChatResponse(result);
  }

  protected override async onSubmissionStatus(
    submission: ThinkSubmissionInspection,
  ): Promise<void> {
    if (
      this.#skipTerminalHooks &&
      ["completed", "error", "aborted", "skipped"].includes(submission.status)
    ) {
      this.#skippedTerminalHooks++;
      return;
    }
    await super.onSubmissionStatus(submission);
  }

  enableTerminalHooksFixture() {
    this.#skipTerminalHooks = false;
  }

  async recoverIncidentFixture(input: { requestId: string; recoveryRootRequestId: string }) {
    return this.onChatRecovery({
      ...input,
      incidentId: "fixture-stale-recovery",
      attempt: 1,
      maxAttempts: 1,
      recoveryKind: "continue",
      streamId: "fixture-old-stream",
      partialText: "Stale earlier response.",
      partialParts: [],
      recoveryData: null,
      messages: [],
      createdAt: 0,
    });
  }

  protected override createServices(): AssistantServices {
    return {
      ...super.createServices(),
      prepareAdmission: (...args) => invoke("prepareAdmission", args),
      exportAdmission: (...args) => invoke("exportAdmission", args),
      authorizeThread: (...args) => invoke("authorizeThread", args),
    };
  }

  protected override async admitNativeModelRequest(
    input: Parameters<AssistantServices["admitModelRequest"]>[0],
  ): Promise<void> {
    const key = `fixture-native-request:${input.requestId}`;
    if (await this.ctx.storage.get(key)) {
      throw new Error("An existing native receipt cannot authorize provider replay.");
    }

    // Hold this response only after the immutable local request receipt exists.
    await this.ctx.storage.put(key, input);
    await invoke("nativeReceiptStored", [input]);
  }

  override async submitMessages(...args: Parameters<RuntimeFixture["submitMessages"]>) {
    // Fault injection surrounds, rather than replaces, native durable submission.
    await invoke("beforeNativeSubmit", []);
    const submitted = await super.submitMessages(...args);
    await invoke("afterNativeSubmit", []);

    return submitted;
  }

  override getAIBinding(): Ai {
    return {
      async run(_model: unknown, params: unknown) {
        const response = await fetch("https://assistant-service.test/model", {
          method: "POST",
          body: JSON.stringify([params]),
        });
        if (!response.ok || !response.body) throw new Error("Fixture model unavailable.");

        return response.body;
      },
    } as unknown as Ai;
  }

  async inspectNativeFixture() {
    const receipts = await this.ctx.storage.list({ prefix: "fixture-native-request:" });

    return JSON.stringify({
      instanceId: this.instanceId,
      state: this.state,
      submissions: await this.listSubmissions(),
      receipts: [...receipts.values()],
      skippedTerminalHooks: this.#skippedTerminalHooks,
    });
  }

  async mutateThreadContextFixture(action: "corrupt" | "actor-mismatch") {
    const key = "assistant-thread-context:v1";
    const snapshot = await this.ctx.storage.get<Record<string, unknown>>(key);

    if (!snapshot) throw new Error("Thread context snapshot is missing.");
    if (action === "corrupt") {
      await this.ctx.storage.put(key, { ...snapshot, messages: "invalid" });
    } else {
      await this.ctx.storage.put(key, {
        ...snapshot,
        actorId: "10000000-0000-4000-8000-000000000099",
      });
    }

    return null;
  }
}

type Environment = { ASSISTANT_AGENT: DurableObjectNamespace<AssistantAgent> };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const scope = {
      workspaceId: z.uuid().parse(url.searchParams.get("workspaceId")),
      threadId: z.uuid().parse(url.searchParams.get("threadId")),
    };
    const turnId = z.uuid().parse(url.searchParams.get("turnId"));
    const actorId = z.uuid().parse(url.searchParams.get("actorId"));
    const agent = env.ASSISTANT_AGENT.get(
      env.ASSISTANT_AGENT.idFromName(assistantAgentName(scope)),
    );
    try {
      switch (url.pathname) {
        case "/accept":
          return Response.json(await agent.acceptTurn(await request.json()));
        case "/admit":
          return Response.json(await agent.admitAssistantTurn(await request.json()));
        case "/pending":
          return Response.json(await agent.pendingTurn({ ...scope, actorId }));
        case "/cancel":
          return Response.json(await agent.cancelAcceptedTurn({ ...scope, turnId, actorId }));
        case "/inspect":
          return new Response(await agent.inspectNativeFixture(), {
            headers: { "content-type": "application/json" },
          });
        case "/arm-context-snapshot":
          await agent.armContextSnapshotFixture();

          return Response.json(null);
        case "/wait-context-snapshot":
          return Response.json(await Promise.resolve(agent.waitForContextSnapshotFixture()));
        case "/mutate-context":
          return Response.json(
            await agent.mutateThreadContextFixture(
              z
                .enum(["corrupt", "actor-mismatch"])
                .parse(z.object({ action: z.string() }).parse(await request.json()).action),
            ),
          );
        case "/reconcile":
          await agent.reconcileAssistantAdmission();

          return Response.json(null);
        case "/recover":
          return Response.json(await agent.recoverFixture());
        case "/recover-incident":
          return Response.json(
            await agent.recoverIncidentFixture(
              z
                .object({ requestId: z.string(), recoveryRootRequestId: z.string() })
                .parse(await request.json()),
            ),
          );
        case "/enable-terminal-hooks":
          await agent.enableTerminalHooksFixture();

          return Response.json(null);
        case "/rejections":
          return Response.json(
            await agent.rejectedAdmissions({
              ...scope,
              actorId,
              ...(url.searchParams.has("cursor")
                ? { cursor: url.searchParams.get("cursor")! }
                : {}),
            }),
          );
        case "/lease":
          return Response.json(await agent.createOutputLease({ ...scope, turnId, actorId }));
        case "/output":
          return new Response(
            await agent.openAcceptedTurnOutput({
              ...scope,
              turnId,
              ticket: url.searchParams.get("ticket") ?? "",
            }),
            { headers: { "content-type": "application/x-ndjson" } },
          );
        default:
          return new Response("Not found", { status: 404 });
      }
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Environment>;
