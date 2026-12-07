import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { z } from "zod";

import {
  assistantHistoryInputSchema,
  assistantOutputThreadScopeSchema,
  assistantScopeSchema,
  type AssistantMessage,
  type AssistantThread,
} from "../../src/contracts/assistant";
import { conversationSummaryScopeSchema } from "../../src/contracts/conversation-summaries";
import { expect, test, timestamp, workspaceId, type WorkspaceFixture } from "./workspace-fixture";

/** Saved-history layout acceptance, with no inference or domain mutations. */
async function layoutFixture(page: Page, workspace: WorkspaceFixture) {
  const note = workspace.seedNote({ title: "Long conversation layout" });
  const thread: AssistantThread = {
    id: randomUUID(),
    noteId: note.id,
    title: "Layout acceptance",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const longUrl = `https://example.test/${"long-path-segment".repeat(40)}`;
  const columns = Array.from({ length: 24 }, (_, index) => `Column ${index + 1}`);
  const message: AssistantMessage = {
    id: randomUUID(),
    threadId: thread.id,
    turnId: randomUUID(),
    role: "assistant",
    text: [
      "## A detailed answer",
      ...Array.from(
        { length: 20 },
        (_, index) =>
          `Detail ${index + 1}. ${"A useful explanation with enough prose to read and scroll. ".repeat(5)}`,
      ),
      longUrl,
      "```text",
      `local-code-scroll-${"abcdefghij".repeat(100)}`,
      "```",
      [
        `| ${columns.join(" | ")} |`,
        `| ${columns.map(() => "---").join(" | ")} |`,
        `| ${columns.map(() => "Evidence").join(" | ")} |`,
      ].join("\n"),
      "End of detailed answer.",
    ].join("\n\n"),
    tools: [
      ...Array.from({ length: 12 }, (_, index) => ({
        id: randomUUID(),
        name: "notes_get",
        status: "succeeded" as const,
        summary: `Read source note ${index + 1}.`,
        sources: [],
      })),
      {
        id: randomUUID(),
        name: "research_dispatch",
        status: "uncertain",
        summary: "Research acceptance needs confirmation.",
        sources: [],
      },
    ],
    sources: [{ kind: "note", id: note.id, label: "Original note", revision: 1 }],
    createdAt: timestamp,
  };
  await page.route("**/api/assistant.*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/assistant.outputThreadLease") {
      expect(request.method()).toBe("POST");
      expect(assistantOutputThreadScopeSchema.parse(request.postDataJSON())).toEqual({
        workspaceId,
        threadId: thread.id,
      });
      return route.fulfill({
        status: 501,
        json: {
          error: {
            message: "Provisional output is disabled in this saved-history layout fixture.",
            code: -32603,
            data: { code: "NOT_IMPLEMENTED", httpStatus: 501 },
          },
        },
      });
    }
    expect(request.method()).toBe("GET");
    const raw: unknown = JSON.parse(url.searchParams.get("input") ?? "{}");
    expect(assistantScopeSchema.parse(raw).workspaceId).toBe(workspaceId);
    const ok = (data: unknown) => route.fulfill({ json: { result: { data } } });
    switch (url.pathname) {
      case "/api/assistant.rejectedAdmissions": {
        const input = assistantScopeSchema
          .extend({
            threadId: z.uuid(),
            limit: z.literal(20),
            cursor: z.string().optional(),
            revision: z.string().optional(),
            direction: z.enum(["forward", "backward"]).optional(),
          })
          .strict()
          .parse(raw);
        expect(input.threadId).toBe(thread.id);
        return ok({ items: [], nextCursor: null });
      }
      case "/api/assistant.availability":
        assistantScopeSchema.strict().parse(raw);
        return ok({ enabled: true, reason: null });
      case "/api/assistant.threads":
      case "/api/assistant.artifacts":
        assistantScopeSchema.extend({ noteId: z.uuid().optional() }).strict().parse(raw);
        return ok(url.pathname.endsWith(".threads") ? [thread] : []);
      case "/api/assistant.history":
        expect(
          assistantHistoryInputSchema
            .extend({ direction: z.enum(["forward", "backward"]).optional() })
            .strict()
            .parse(raw).threadId,
        ).toBe(thread.id);
        return ok({
          thread,
          messages: [message],
          activeTurn: null,
          latestTurn: null,
          nextCursor: null,
        });
      case "/api/assistant.conversationSummary":
        expect(conversationSummaryScopeSchema.parse(raw).threadId).toBe(thread.id);
        return ok(null);
      default:
        throw new Error(`Unexpected layout request: ${url.pathname}`);
    }
  });
  await page.goto(`/notes/${note.id}`);
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  const panel = page.getByRole("region", { name: "Assistant", exact: true });
  await expect(panel.getByText("End of detailed answer.", { exact: true })).toBeAttached();
  return { panel, longUrl };
}

async function expectBounded(panel: Locator, page: Page) {
  // Measure stable layout, not two different frames of the dialog's entrance.
  await panel.evaluate(async (node) => {
    const animations = node.closest('[role="dialog"]')?.getAnimations() ?? [];
    await Promise.all(animations.map((animation) => animation.finished.catch(() => {})));
  });
  const viewport = panel.locator("[data-radix-scroll-area-viewport]");
  const composer = panel.getByRole("textbox", { name: "Message Assistant" });
  await expect(composer).toBeInViewport({ ratio: 1 });
  await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeInViewport({
    ratio: 1,
  });
  const bounds = await viewport.evaluate((node) => ({
    width: node.clientWidth,
    scrollWidth: node.scrollWidth,
    height: node.clientHeight,
    scrollHeight: node.scrollHeight,
  }));
  expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.width + 1);
  expect(bounds.height).toBeGreaterThan(150);
  expect(bounds.scrollHeight).toBeGreaterThan(bounds.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    page.viewportSize()!.width,
  );
  const before = await composer.boundingBox();
  await viewport.evaluate((node) => {
    node.scrollTop = 0;
    node.dispatchEvent(new Event("scroll"));
  });
  await expect(panel.getByRole("heading", { name: "A detailed answer" })).toBeInViewport();
  expect((await composer.boundingBox())!.y).toBe(before!.y);
  return viewport;
}

async function expectHitTarget(control: Locator) {
  await expect
    .poll(() =>
      control.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return !!hit && node.contains(hit);
      }),
    )
    .toBe(true);
}

test("desktop Ask bounds long prose, URLs and tools, expands reversibly without losing draft or scroll", async ({
  page,
  workspace,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel, longUrl } = await layoutFixture(page, workspace);
  const viewport = await expectBounded(panel, page);
  const composer = panel.getByRole("textbox", { name: "Message Assistant" });
  await composer.fill("Keep my draft while resizing.");
  await page.screenshot({
    path: test.info().outputPath("ask-desktop.png"),
    animations: "disabled",
  });
  const originalWidth = (await panel.boundingBox())!.width;
  await panel.getByRole("button", { name: "Expand Ask", exact: true }).click();
  await expectHitTarget(page.getByRole("button", { name: "Note actions", exact: true }));
  expect((await panel.boundingBox())!.width).toBeGreaterThan(originalWidth + 80);
  expect(
    (await page.getByRole("region", { name: "Note content", exact: true }).boundingBox())!.width,
  ).toBeGreaterThanOrEqual(280);
  await expect(composer).toHaveValue("Keep my draft while resizing.");
  await expect.poll(() => viewport.evaluate((node) => node.scrollTop)).toBe(0);
  await panel.getByRole("button", { name: "Restore Ask width", exact: true }).click();
  expect((await panel.boundingBox())!.width).toBeCloseTo(originalWidth, 0);
  await expect(panel.getByRole("link", { name: longUrl, exact: true })).toHaveCSS(
    "overflow-wrap",
    "anywhere",
  );
  const pre = panel.locator("pre");
  expect(await pre.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  await pre.evaluate((node) => {
    node.scrollLeft = 200;
  });
  expect(await pre.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
  const tableWrapper = panel.locator("table").locator("..");
  expect(await tableWrapper.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  await expect(tableWrapper).toHaveCSS("overflow-x", "auto");
  const activity = panel.locator("summary").filter({ hasText: "Tool activity (13)" });
  await activity.scrollIntoViewIfNeeded();
  await expect(
    panel.getByText("Research acceptance needs confirmation.", { exact: false }).first(),
  ).toBeVisible();
  await expect(panel.getByText("Read source note 1.", { exact: true })).toBeHidden();
  await activity.click();
  await panel.locator("summary").filter({ hasText: "Read note" }).first().click();
  await expect(panel.getByText("Read source note 1.", { exact: true })).toBeVisible();
  await expect(composer).toBeInViewport({ ratio: 1 });
  await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeInViewport({
    ratio: 1,
  });
});

test("mobile Ask is a nonmodal companion, keeps composer and player usable, and restores trigger focus", async ({
  page,
  workspace,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      value: () => {
        const audio = new AudioContext();
        return Promise.resolve(audio.createMediaStreamDestination().stream);
      },
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const { panel } = await layoutFixture(page, workspace);
  const viewport = await expectBounded(panel, page);
  const composer = panel.getByRole("textbox", { name: "Message Assistant" });
  await expect(composer).toBeFocused();
  await composer.fill("Mobile draft");
  await page.screenshot({ path: test.info().outputPath("ask-mobile.png"), animations: "disabled" });
  const composerNode = await composer.elementHandle();
  await viewport.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await panel.locator("summary").filter({ hasText: "Tool activity (13)" }).click();
  await expect(composer).toBeInViewport({ ratio: 1 });
  await composer.evaluate((node: HTMLTextAreaElement) => {
    node.focus();
    node.setSelectionRange(3, 8);
  });
  // Following the latest message preserves its bottom anchor as the viewport
  // shrinks; the pixel scrollTop must change with the available message height.
  const bottomGap = () =>
    viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop);
  const mobileBottomGap = await bottomGap();
  // A reduced layout viewport approximates keyboard pressure, not a real
  // mobile keyboard or visualViewport acceptance test.
  await page.setViewportSize({ width: 390, height: 480 });
  await expect.poll(bottomGap).toBeCloseTo(mobileBottomGap, 0);
  expect(
    await composerNode.evaluate((node) => node.isConnected && node === document.activeElement),
  ).toBe(true);
  await expect(composer).toHaveJSProperty("selectionStart", 3);
  await expect(composer).toHaveJSProperty("selectionEnd", 8);
  await expect(composer).toBeInViewport({ ratio: 1 });
  await expectHitTarget(composer);
  await expectHitTarget(panel.getByRole("button", { name: "Send", exact: true }));
  await expect(
    page.getByRole("complementary", { name: "Ask about this note", exact: true }),
  ).toBeVisible();
  const dock = page.getByRole("region", { name: "Audio recorder", exact: true });
  await expect(dock).toBeVisible();
  await expectHitTarget(dock.getByRole("button", { name: "Record", exact: true }));
  await page.screenshot({
    path: test.info().outputPath("ask-mobile-short.png"),
    animations: "disabled",
  });
  await dock.getByRole("button", { name: "Record", exact: true }).click();
  await expect(dock.getByRole("button", { name: "Stop recording", exact: true })).toBeVisible();
  await composer.focus();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("complementary", { name: "Ask about this note", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Ask", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(composer).toHaveValue("Mobile draft");
  await expect(composer).toBeInViewport({ ratio: 1 });
  expect(workspace.mutations).toHaveLength(0);
});

test("Ask retains its reading anchor and follow preference across responsive widths", async ({
  page,
  workspace,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel } = await layoutFixture(page, workspace);
  const viewport = panel.locator("[data-radix-scroll-area-viewport]");
  const composer = panel.getByRole("textbox", { name: "Message Assistant" });
  await composer.fill("Keep the same composer node across widths.");
  await composer.evaluate((node: HTMLTextAreaElement) => {
    node.setSelectionRange(8, 12);
    node.focus();
  });
  const composerNode = await composer.elementHandle();
  const paragraph = panel.locator("p").filter({ hasText: /^Detail 10\./ });
  await paragraph.evaluate((node) => {
    const scroller = node.closest<HTMLElement>("[data-radix-scroll-area-viewport]")!;
    scroller.scrollTop +=
      node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 20;
    scroller.dispatchEvent(new Event("scroll"));
  });
  const offset = () =>
    paragraph.evaluate(
      (node) =>
        node.getBoundingClientRect().top -
        node.closest("[data-radix-scroll-area-viewport]")!.getBoundingClientRect().top,
    );
  await expect.poll(offset).toBeCloseTo(-20, 0);
  await panel.getByRole("button", { name: "Expand Ask", exact: true }).click();
  await expect.poll(offset).toBeCloseTo(-20, 0);
  await panel.getByRole("button", { name: "Restore Ask width", exact: true }).click();
  await expect.poll(offset).toBeCloseTo(-20, 0);
  for (const width of [390, 1100, 1199, 1200, 1440, 1100, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await composerNode.evaluate((node) => node.isConnected)).toBe(true);
    await expect(composer).toHaveJSProperty("selectionStart", 8);
    await expect(composer).toHaveJSProperty("selectionEnd", 12);
    const header = await page.locator("[data-note-header]").boundingBox();
    const dock = await page
      .getByRole("region", { name: "Audio recorder", exact: true })
      .boundingBox();
    expect(header!.width).toBeCloseTo(dock!.width, 0);
    if (width === 1200) {
      const [lane, ask, note] = await Promise.all([
        page.getByRole("region", { name: "Note content", exact: true }).boundingBox(),
        page.getByRole("complementary", { name: "Ask about this note", exact: true }).boundingBox(),
        page.locator("[data-note-wide]").boundingBox(),
      ]);
      expect(lane!.x + lane!.width).toBeLessThanOrEqual(ask!.x + 1);
      expect(ask!.x + ask!.width).toBeLessThanOrEqual(note!.x + note!.width + 1);
    }
    await expect.poll(offset).toBeCloseTo(-20, 0);
    expect(
      await viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop),
    ).toBeGreaterThan(200);
  }
  await viewport.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
    node.dispatchEvent(new Event("scroll"));
  });
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(() =>
        viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop),
      )
      .toBeLessThanOrEqual(1);
  }
});

test("desktop Ask Send stays hit-testable above the active recording dock", async ({
  page,
  workspace,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      value: () => {
        const audio = new AudioContext();
        return Promise.resolve(audio.createMediaStreamDestination().stream);
      },
    });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel } = await layoutFixture(page, workspace);
  const dock = page.getByRole("region", { name: "Audio recorder", exact: true });
  await dock.getByRole("button", { name: "Record", exact: true }).click();
  await expect(dock.getByRole("button", { name: "Stop recording", exact: true })).toBeVisible();
  const composer = panel.getByRole("textbox", { name: "Message Assistant" });
  await composer.fill("A question while recording");
  const send = panel.getByRole("button", { name: "Send", exact: true });
  for (const height of [900, 650]) {
    await page.setViewportSize({ width: 1440, height });
    await expectHitTarget(send);
    await expectHitTarget(composer);
    const [sendBox, dockBox] = await Promise.all([send.boundingBox(), dock.boundingBox()]);
    expect(sendBox!.y + sendBox!.height).toBeLessThanOrEqual(dockBox!.y);
  }
});
