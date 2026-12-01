import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { z } from "zod";

import {
  type AssistantMessage,
  type AssistantThread,
  assistantSendReceiptSchema,
} from "../../src/contracts/assistant";
import {
  ASSISTANT_ADMISSION_REJECTED_MESSAGE,
  assistantRejectedAdmissionSchema,
} from "../../src/contracts/assistant/admission";
import { expect, test, timestamp, workspaceId, type WorkspaceFixture } from "./workspace-fixture";

/** Mocked archive/query UX only. No inference, real authentication or SQL acceptance. */
async function archiveFixture(page: Page, workspace: WorkspaceFixture) {
  const note = workspace.seedNote({ title: "Accepted message archive" });
  const thread: AssistantThread = {
    id: randomUUID(),
    noteId: note.id,
    title: "Accepted message archive",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const canonicalTurnId = randomUUID();
  const canonical: AssistantMessage = {
    id: randomUUID(),
    threadId: thread.id,
    turnId: canonicalTurnId,
    role: "user",
    text: "Later valid conversation message",
    tools: [],
    sources: [],
    createdAt: timestamp,
  };
  const rejected = (text: string) => {
    const turnId = randomUUID();
    return assistantRejectedAdmissionSchema.parse({
      receipt: {
        id: turnId,
        threadId: thread.id,
        status: "failed",
        error: ASSISTANT_ADMISSION_REJECTED_MESSAGE,
        createdAt: timestamp,
        updatedAt: timestamp,
        userMessage: { ...canonical, id: randomUUID(), turnId, text },
        // Both refusals can retain this original position; never use it as a key.
        acceptanceSequence: 1,
        previousMessageId: null,
        replayed: false,
      },
      reason: "order_changed",
    });
  };
  const first = rejected("  Original accepted text\n<b>Keep this exact text</b>  ");
  const second = rejected("An older accepted request");
  const state = {
    firstPage: [first],
    secondPage: [second],
    requests: [] as Array<{ cursor?: string; revision?: string; limit: number }>,
    waitForArchive: null as Promise<void> | null,
    failArchive: false,
    verifiedThread: true,
    latestFailure: false,
    active: false,
    revision: null as string | null,
  };
  await page.route("**/api/assistant.*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const ok = (data: unknown) => route.fulfill({ json: { result: { data } } });
    if (url.pathname === "/api/assistant.outputThreadLease") {
      return route.fulfill({
        status: 501,
        json: {
          error: {
            message: "Provisional output is disabled in this archive fixture.",
            code: -32603,
            data: { code: "NOT_IMPLEMENTED", httpStatus: 501 },
          },
        },
      });
    }
    expect(request.method()).toBe("GET");
    const raw: unknown = JSON.parse(url.searchParams.get("input") ?? "{}");
    expect(z.object({ workspaceId: z.literal(workspaceId) }).parse(raw).workspaceId).toBe(
      workspaceId,
    );
    switch (url.pathname) {
      case "/api/assistant.availability":
        return ok({ enabled: true, reason: null });
      case "/api/assistant.threads":
        return ok(state.verifiedThread ? [thread] : []);
      case "/api/assistant.artifacts":
        return ok([]);
      case "/api/assistant.conversationSummary":
        return ok(null);
      case "/api/assistant.history":
        return ok({
          thread,
          messages: [canonical],
          activeTurn: state.active ? { ...first.receipt, status: "running", error: null } : null,
          // A stale/latest failure projection must not duplicate the archive error.
          latestTurn: state.latestFailure
            ? assistantSendReceiptSchema.parse(first.receipt)
            : {
                id: canonicalTurnId,
                threadId: thread.id,
                status: "succeeded",
                error: null,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
          rejectedAdmissionsRevision: state.revision,
          nextCursor: null,
        });
      case "/api/assistant.rejectedAdmissions": {
        const input = z
          .object({
            workspaceId: z.literal(workspaceId),
            threadId: z.literal(thread.id),
            limit: z.literal(20),
            cursor: z.string().optional(),
            revision: z.string().optional(),
            direction: z.enum(["forward", "backward"]).optional(),
          })
          .strict()
          .parse(raw);
        state.requests.push({
          limit: input.limit,
          ...(input.cursor ? { cursor: input.cursor } : {}),
          ...(input.revision ? { revision: input.revision } : {}),
        });
        await state.waitForArchive;
        if (state.failArchive) {
          return route.fulfill({
            status: 400,
            json: {
              error: {
                message: "Synthetic archive read failure.",
                code: -32600,
                data: { code: "BAD_REQUEST", httpStatus: 400 },
              },
            },
          });
        }
        return ok({
          items: input.cursor ? state.secondPage : state.firstPage,
          nextCursor: !input.cursor && state.secondPage.length ? "older-accepted-requests" : null,
        });
      }
      default:
        throw new Error(`Unexpected archive fixture request: ${url.pathname}`);
    }
  });
  const open = async () => {
    await page.goto(`/notes/${note.id}`);
    const panel = page.getByRole("region", { name: "Assistant", exact: true });
    if (!(await panel.isVisible())) {
      await page.getByRole("button", { name: "Ask", exact: true }).click();
    }
    await expect(panel).toBeVisible();
    return panel;
  };
  return { state, first, second, canonical, open };
}

test("keeps refused acknowledgements separate from valid history and pages by cursor", async ({
  page,
  workspace,
}) => {
  const fixture = await archiveFixture(page, workspace);
  fixture.state.latestFailure = true;
  const panel = await fixture.open();
  const archive = panel.getByRole("region", { name: "Unfinished accepted messages" });
  await expect(archive).toBeVisible();
  const first = archive.locator(`[data-message-id="rejected:${fixture.first.receipt.id}"]`);
  expect(await first.locator("p").first().textContent()).toBe(
    fixture.first.receipt.userMessage.text,
  );
  await expect(first.locator("b")).toHaveCount(0);
  await expect(panel.getByText(fixture.canonical.text, { exact: true })).toBeVisible();
  await expect(archive.getByText(fixture.canonical.text, { exact: true })).toHaveCount(0);
  await expect(panel.getByText(ASSISTANT_ADMISSION_REJECTED_MESSAGE, { exact: true })).toHaveCount(
    1,
  );
  expect(fixture.state.requests).toEqual([{ limit: 20 }]);

  await archive.getByRole("button", { name: "Load more accepted messages" }).click();
  await expect(
    archive.getByText(fixture.second.receipt.userMessage.text, { exact: true }),
  ).toBeVisible();
  await expect(archive.getByRole("article", { name: "Failed accepted message" })).toHaveCount(2);
  await expect(archive.getByRole("button", { name: "Load more accepted messages" })).toHaveCount(0);
  expect(fixture.state.requests).toEqual([
    { limit: 20 },
    { limit: 20, cursor: "older-accepted-requests" },
  ]);
  await expect(panel.getByText(fixture.canonical.text, { exact: true })).toBeAttached();
});

test("archive delays and failed pagination preserve Send and already loaded messages", async ({
  page,
  workspace,
}) => {
  const fixture = await archiveFixture(page, workspace);
  let release!: () => void;
  fixture.state.waitForArchive = new Promise<void>((resolve) => {
    release = resolve;
  });
  const panel = await fixture.open();
  await expect(panel.getByText(fixture.canonical.text, { exact: true })).toBeVisible();
  await panel.getByRole("textbox", { name: "Message Assistant" }).fill("A newer unsent draft");
  await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await expect(panel.getByRole("region", { name: "Unfinished accepted messages" })).toHaveCount(0);
  release();
  const archive = panel.getByRole("region", { name: "Unfinished accepted messages" });
  await expect(archive).toBeVisible();
  fixture.state.failArchive = true;
  await archive.getByRole("button", { name: "Load more accepted messages" }).click();
  await expect(archive.getByRole("button", { name: "Retry archive" })).toBeVisible();
  await expect(archive.getByRole("article", { name: "Failed accepted message" })).toHaveCount(1);
  await expect(panel.getByText(fixture.canonical.text, { exact: true })).toBeAttached();
  await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await expect(panel.getByRole("textbox", { name: "Message Assistant" })).toHaveValue(
    "A newer unsent draft",
  );

  fixture.state.failArchive = false;
  await archive.getByRole("button", { name: "Retry archive" }).click();
  await expect(archive.getByRole("article", { name: "Failed accepted message" })).toHaveCount(2);
  await expect(archive.getByRole("button", { name: "Retry archive" })).toHaveCount(0);
  expect(fixture.state.requests.slice(-2)).toEqual([
    { limit: 20, cursor: "older-accepted-requests" },
    { limit: 20, cursor: "older-accepted-requests" },
  ]);
});

test("hides empty archives and does not query an unverified thread", async ({
  page,
  workspace,
}) => {
  const fixture = await archiveFixture(page, workspace);
  fixture.state.firstPage = [];
  fixture.state.secondPage = [];
  const panel = await fixture.open();
  await expect.poll(() => fixture.state.requests.length).toBe(1);
  await expect(panel.getByRole("region", { name: "Unfinished accepted messages" })).toHaveCount(0);
  fixture.state.verifiedThread = false;
  await page.reload();
  if (!(await panel.isVisible())) {
    await page.getByRole("button", { name: "Ask", exact: true }).click();
  }
  await expect(panel.getByText("Start with a question", { exact: true })).toBeVisible();
  expect(fixture.state.requests).toEqual([{ limit: 20 }]);
});

test("history polling refreshes a newly refused command with output sockets disabled", async ({
  page,
  workspace,
}) => {
  const fixture = await archiveFixture(page, workspace);
  fixture.state.active = true;
  fixture.state.firstPage = [];
  fixture.state.secondPage = [];
  const panel = await fixture.open();
  await expect(panel.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect.poll(() => fixture.state.requests.length).toBe(1);
  await expect(panel.getByRole("region", { name: "Unfinished accepted messages" })).toHaveCount(0);

  fixture.state.active = false;
  fixture.state.latestFailure = true;
  fixture.state.revision = "archive-rejected-1";
  fixture.state.firstPage = [fixture.first];
  const archive = panel.getByRole("region", { name: "Unfinished accepted messages" });
  await expect(archive).toBeVisible();
  await expect(archive.getByRole("article", { name: "Failed accepted message" })).toHaveCount(1);
  await expect(panel.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(panel.getByText(fixture.canonical.text, { exact: true })).toBeAttached();
  expect(fixture.state.requests).toContainEqual({ limit: 20, revision: "archive-rejected-1" });
});

test("a failed revision refresh retains the prior archive until its retry succeeds", async ({
  page,
  workspace,
}) => {
  const fixture = await archiveFixture(page, workspace);
  fixture.state.active = true;
  fixture.state.secondPage = [];
  const panel = await fixture.open();
  const archive = panel.getByRole("region", { name: "Unfinished accepted messages" });
  await expect(archive.getByRole("article", { name: "Failed accepted message" })).toHaveCount(1);
  fixture.state.failArchive = true;
  fixture.state.active = false;
  fixture.state.latestFailure = true;
  fixture.state.revision = "archive-rejected-2";
  fixture.state.firstPage = [fixture.second, fixture.first];
  await expect(archive.getByRole("button", { name: "Retry archive" })).toBeVisible();
  await expect(archive.getByRole("article", { name: "Failed accepted message" })).toHaveCount(1);
  const original = archive.locator(`[data-message-id="rejected:${fixture.first.receipt.id}"]`);
  expect(await original.locator("p").first().textContent()).toBe(
    fixture.first.receipt.userMessage.text,
  );

  fixture.state.failArchive = false;
  await archive.getByRole("button", { name: "Retry archive" }).click();
  await expect(archive.getByRole("article", { name: "Failed accepted message" })).toHaveCount(2);
  await expect(archive.getByRole("button", { name: "Retry archive" })).toHaveCount(0);
  expect(fixture.state.requests.slice(-2)).toEqual([
    { limit: 20, revision: "archive-rejected-2" },
    { limit: 20, revision: "archive-rejected-2" },
  ]);
});
