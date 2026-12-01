import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";

import { ZodError } from "zod";

import type { AssistantSendReceipt } from "../../src/contracts/assistant";
import { WorkspaceError } from "../../src/contracts/workspace";
import { createAssistantRepository } from "../../src/db/assistant";
import { workspaceMemberships } from "../../src/db/schema";
import { db, setupDatabase, teardownDatabase, workspace } from "./fixture";

before(setupDatabase);
after(teardownDatabase);

const assistant = createAssistantRepository(db);
const policy = { version: 1, model: "test-only", maxSteps: 1 };
const code = (expected: WorkspaceError["code"]) => (error: unknown) =>
  error instanceof WorkspaceError && error.code === expected;

async function fixture(turnCount = 4) {
  const owner = await workspace();
  const thread = await assistant.openThread(owner.principal, owner.workspaceId, randomUUID(), null);
  const receipts: AssistantSendReceipt[] = [];

  for (let index = 0; index < turnCount; index += 1) {
    const receipt = await assistant.requestTurnReceipt(
      owner.principal,
      owner.workspaceId,
      thread.id,
      randomUUID(),
      `Question ${index + 1}`,
      policy,
    );

    await assistant.beginTurn(owner.workspaceId, receipt.id);
    await assistant.completeTurn(owner.workspaceId, receipt.id, {
      text: `Answer ${index + 1}`,
      tools: [],
      sources: [],
    });
    receipts.push(receipt);
  }

  return { ...owner, thread, receipts };
}

void describe("rejected admission history absence proof", () => {
  void it("does not mark a committed user message on an older SQL page as rejected", async () => {
    const f = await fixture();
    const oldReceipt = f.receipts[0]!;
    const page = await assistant.history(
      f.principal,
      f.workspaceId,
      f.thread.id,
      undefined,
      2,
      oldReceipt.id,
    );

    assert.equal(page.messages.length, 2);
    assert.ok(page.nextCursor);
    assert.ok(page.messages.every((message) => message.turnId !== oldReceipt.id));
    assert.equal("latestRejectedAdmissionId" in page, false);

    const all = await assistant.history(f.principal, f.workspaceId, f.thread.id);

    assert.ok(all.messages.some((message) => message.id === oldReceipt.userMessage.id));
    assert.deepEqual(page.latestTurn, all.latestTurn);
    assert.equal(page.latestAcceptanceSequence, all.latestAcceptanceSequence);
  });

  void it("marks a truly absent rejected turn even when SQL history has older pages", async () => {
    const f = await fixture();
    const rejectedId = randomUUID();
    const baseline = await assistant.history(f.principal, f.workspaceId, f.thread.id, undefined, 2);
    const page = await assistant.history(
      f.principal,
      f.workspaceId,
      f.thread.id,
      undefined,
      2,
      rejectedId,
    );

    assert.ok(page.nextCursor);
    assert.deepEqual(page, { ...baseline, latestRejectedAdmissionId: rejectedId });
  });

  void it("checks outside a cursor page even when that page is the final SQL page", async () => {
    const f = await fixture();
    const newerReceipt = f.receipts.at(-1)!;
    let page = await assistant.history(f.principal, f.workspaceId, f.thread.id, undefined, 2);
    let lastCursor: string | undefined;

    while (page.nextCursor) {
      lastCursor = page.nextCursor;
      page = await assistant.history(
        f.principal,
        f.workspaceId,
        f.thread.id,
        lastCursor,
        2,
        newerReceipt.id,
      );
      assert.equal("latestRejectedAdmissionId" in page, false);
    }

    assert.ok(lastCursor);
    assert.equal(page.nextCursor, null);
    assert.ok(page.messages.every((message) => message.turnId !== newerReceipt.id));
    const rejectedId = randomUUID();
    const absent = await assistant.history(
      f.principal,
      f.workspaceId,
      f.thread.id,
      lastCursor,
      2,
      rejectedId,
    );

    assert.deepEqual(absent, { ...page, latestRejectedAdmissionId: rejectedId });
  });

  void it("uses complete first-page history to distinguish present, absent and unspecified IDs", async () => {
    const f = await fixture(1);
    const receipt = f.receipts[0]!;
    const baseline = await assistant.history(f.principal, f.workspaceId, f.thread.id);
    const present = await assistant.history(
      f.principal,
      f.workspaceId,
      f.thread.id,
      undefined,
      30,
      receipt.id,
    );
    const rejectedId = randomUUID();
    const absent = await assistant.history(
      f.principal,
      f.workspaceId,
      f.thread.id,
      undefined,
      30,
      rejectedId,
    );

    assert.equal(baseline.nextCursor, null);
    assert.equal("latestRejectedAdmissionId" in baseline, false);
    assert.deepEqual(present, baseline);
    assert.deepEqual(absent, { ...baseline, latestRejectedAdmissionId: rejectedId });
    await assert.rejects(
      assistant.history(f.principal, f.workspaceId, f.thread.id, undefined, 30, "invalid-id"),
      (error: unknown) => error instanceof ZodError,
    );
  });

  void it("enforces workspace membership and thread ownership before returning absence markers", async () => {
    const f = await fixture(0);
    const peer = await workspace();
    const rejectedId = randomUUID();

    await assert.rejects(
      assistant.history(peer.principal, f.workspaceId, f.thread.id, undefined, 2, rejectedId),
      code("forbidden"),
    );
    await db.insert(workspaceMemberships).values({
      workspaceId: f.workspaceId,
      userId: peer.principal.id,
    });
    await assert.rejects(
      assistant.history(peer.principal, f.workspaceId, f.thread.id, undefined, 2, rejectedId),
      code("not_found"),
    );
    const empty = await assistant.history(
      f.principal,
      f.workspaceId,
      f.thread.id,
      undefined,
      2,
      rejectedId,
    );

    assert.deepEqual(empty.messages, []);
    assert.equal(empty.latestRejectedAdmissionId, rejectedId);
  });
});
