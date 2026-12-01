import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { and, eq } from "drizzle-orm";

import type { AssistantExecution } from "../../src/ai/assistant";
import { assistantPolicySchema } from "../../src/config/assistant";
import type { AssistantSendReceipt } from "../../src/contracts/assistant";
import {
  AdmissionExportRejectedError,
  type AdmissionExportRejectionReason,
  ASSISTANT_ADMISSION_REJECTED_MESSAGE,
  assistantRejectedAdmissionSchema,
} from "../../src/contracts/assistant/admission";
import { WorkspaceError } from "../../src/contracts/workspace";
import { createAssistantRepository } from "../../src/db/assistant";
import { assistantMessages, assistantTurns } from "../../src/db/assistant-schema";
import { workspaceMemberships, workspaces } from "../../src/db/schema";
import { db, note, repository, setupDatabase, sql, teardownDatabase, workspace } from "./fixture";

before(setupDatabase);
after(teardownDatabase);

const assistant = createAssistantRepository(db);
const policy = assistantPolicySchema.parse({
  version: "assistant-v1",
  skillVersion: "assistant-skills-v6",
  model: "test-only",
});
const code = (expected: WorkspaceError["code"]) => (error: unknown) =>
  error instanceof WorkspaceError && error.code === expected;
const rejection = (expected: AdmissionExportRejectionReason) => (error: unknown) =>
  error instanceof AdmissionExportRejectedError &&
  error.reason === expected &&
  error.message === ASSISTANT_ADMISSION_REJECTED_MESSAGE;

async function fixture() {
  const owner = await workspace();
  const saved = await repository.saveNote(owner.principal, owner.workspaceId, note());
  const thread = await assistant.openThread(
    owner.principal,
    owner.workspaceId,
    randomUUID(),
    saved.id,
  );

  return { ...owner, note: saved, thread };
}

async function admission(f: Awaited<ReturnType<typeof fixture>>, text = "Question") {
  const input = { workspaceId: f.workspaceId, threadId: f.thread.id, turnId: randomUUID(), text };
  const prepared = await assistant.prepareAdmission(f.principal, input);
  const receipt: AssistantSendReceipt = {
    id: input.turnId,
    threadId: input.threadId,
    status: "queued",
    error: null,
    createdAt: "2026-12-01T00:00:00.123Z",
    updatedAt: "2026-12-01T00:00:00.123Z",
    userMessage: {
      id: prepared.userMessageId,
      threadId: input.threadId,
      turnId: input.turnId,
      role: "user",
      text: text.trim(),
      tools: [],
      sources: [],
      createdAt: "2026-12-01T00:00:00.321Z",
    },
    acceptanceSequence: prepared.acceptanceSequence,
    previousMessageId: prepared.previousMessageId,
    replayed: false,
  };
  const execution: AssistantExecution = {
    workspaceId: f.workspaceId,
    principal: f.principal,
    thread: prepared.thread,
    turn: receipt,
    text,
    policy,
    traceContext: {
      traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
    },
  };

  return { input, prepared, receipt, execution };
}

async function savedTurns(workspaceId: string) {
  return db.select().from(assistantTurns).where(eq(assistantTurns.workspaceId, workspaceId));
}

void describe("DO admission SQL projection", () => {
  void it("prepares a stable user ID and ordering without writing acceptance", async () => {
    const f = await fixture();
    const a = await admission(f);
    const again = await assistant.prepareAdmission(f.principal, a.input);

    assert.deepEqual(again, a.prepared);
    assert.equal(again.existing, null);
    assert.equal(again.acceptanceSequence, 1);
    assert.equal(again.previousMessageId, null);
    assert.deepEqual(await savedTurns(f.workspaceId), []);
    const history = await assistant.history(f.principal, f.workspaceId, f.thread.id);

    assert.deepEqual(history.messages, []);
    assert.equal(history.activeTurn, null);
    await assistant.authorizeThread(f.principal, f.workspaceId, f.thread.id);
  });

  void it("exports exact DO identity, timestamps and order once across concurrent and lost-response retries", async () => {
    const f = await fixture();
    const a = await admission(f, "  Question  ");
    const results = await Promise.all(
      Array.from({ length: 4 }, () => assistant.exportAdmission(a.execution, a.receipt)),
    );

    assert.ok(results.every((turn) => turn.status === "running"));
    assert.ok(results.every((turn) => turn.createdAt === a.receipt.createdAt));
    assert.equal(await assistant.beginTurn(f.workspaceId, a.input.turnId), false);
    const history = await assistant.history(f.principal, f.workspaceId, f.thread.id);

    assert.deepEqual(history.messages, [a.receipt.userMessage]);
    assert.equal((await savedTurns(f.workspaceId)).length, 1);
    const projected = await assistant.execution(f.workspaceId, a.input.turnId);

    assert.deepEqual(projected?.policy, policy);
    assert.deepEqual(projected?.traceContext, a.execution.traceContext);
    const replay = await assistant.prepareAdmission(f.principal, a.input);

    assert.equal(replay.existing?.replayed, true);
    assert.equal(replay.existing?.status, "running");
    assert.equal(replay.acceptanceSequence, a.receipt.acceptanceSequence);
    assert.equal(replay.userMessageId, a.receipt.userMessage.id);
    assert.equal(replay.previousMessageId, a.receipt.previousMessageId);

    await assistant.completeTurn(f.workspaceId, a.input.turnId, {
      text: "Completed answer",
      tools: [],
      sources: [],
    });
    const completed = await assistant.exportAdmission(a.execution, a.receipt);

    assert.equal(completed.status, "succeeded");
    assert.equal(
      (await assistant.history(f.principal, f.workspaceId, f.thread.id)).messages.length,
      2,
    );
    const next = await admission(f, "Next");

    assert.equal(next.prepared.acceptanceSequence, 3);
    assert.notEqual(next.prepared.previousMessageId, a.receipt.userMessage.id);
    await assistant.exportAdmission(next.execution, next.receipt);
    const historical = await assistant.prepareAdmission(f.principal, a.input);

    assert.equal(historical.acceptanceSequence, 1);
    assert.equal(historical.previousMessageId, null);
    assert.equal(historical.existing?.status, "succeeded");
    assert.equal((await assistant.exportAdmission(a.execution, a.receipt)).status, "succeeded");
  });

  void it("does not restart a cancelled SQL projection", async () => {
    const f = await fixture();
    const a = await admission(f);

    await assistant.exportAdmission(a.execution, a.receipt);
    await assistant.cancelTurn(f.principal, f.workspaceId, a.input.turnId);
    assert.equal((await assistant.exportAdmission(a.execution, a.receipt)).status, "cancelled");
    assert.equal(await assistant.beginTurn(f.workspaceId, a.input.turnId), false);
  });

  void it("replays timestamps expressed with an equivalent offset after PostgreSQL normalizes them", async () => {
    const f = await fixture();
    const a = await admission(f);
    const receipt: AssistantSendReceipt = {
      ...a.receipt,
      createdAt: "2026-12-01T05:30:00.123+05:30",
      updatedAt: "2026-12-01T05:30:00.123+05:30",
      userMessage: {
        ...a.receipt.userMessage,
        createdAt: "2026-12-01T05:30:00.321+05:30",
      },
    };
    const execution = { ...a.execution, turn: receipt };
    const first = await assistant.exportAdmission(execution, receipt);
    const replay = await assistant.exportAdmission(execution, receipt);

    assert.deepEqual(replay, first);
    assert.equal(replay.createdAt, a.receipt.createdAt);
    const prepared = await assistant.prepareAdmission(f.principal, a.input);

    assert.equal(prepared.existing?.userMessage.createdAt, a.receipt.userMessage.createdAt);
  });

  void it("rejects changed command text, immutable receipt metadata and pinned policy", async () => {
    const f = await fixture();
    const a = await admission(f);

    await assistant.exportAdmission(a.execution, a.receipt);
    await assert.rejects(
      assistant.prepareAdmission(f.principal, { ...a.input, text: "Changed" }),
      code("command_reused"),
    );
    await assert.rejects(
      assistant.exportAdmission(
        { ...a.execution, text: "Changed" },
        { ...a.receipt, userMessage: { ...a.receipt.userMessage, text: "Changed" } },
      ),
      rejection("identity_conflict"),
    );

    for (const changed of [
      { ...a.receipt, id: randomUUID() },
      { ...a.receipt, userMessage: { ...a.receipt.userMessage, id: randomUUID() } },
      { ...a.receipt, acceptanceSequence: 2 },
      { ...a.receipt, previousMessageId: randomUUID() },
      {
        ...a.receipt,
        userMessage: { ...a.receipt.userMessage, createdAt: "2026-12-01T00:00:01.123Z" },
      },
    ]) {
      await assert.rejects(
        assistant.exportAdmission(a.execution, changed),
        rejection("identity_conflict"),
      );
    }

    await assert.rejects(
      assistant.exportAdmission(
        { ...a.execution, policy: { ...policy, model: "changed-model" } },
        a.receipt,
      ),
      rejection("identity_conflict"),
    );
    assert.equal((await savedTurns(f.workspaceId)).length, 1);
  });

  void it("rejects a stale tail rather than shifting the DO receipt's sequence", async () => {
    const f = await fixture();
    const a = await admission(f);
    const legacy = await assistant.requestTurnReceipt(
      f.principal,
      f.workspaceId,
      f.thread.id,
      randomUUID(),
      "Legacy turn raced preparation",
      policy,
    );

    await assert.rejects(assistant.exportAdmission(a.execution, a.receipt), code("conflict"));
    await assistant.cancelTurn(f.principal, f.workspaceId, legacy.id);
    await assert.rejects(
      assistant.exportAdmission(a.execution, a.receipt),
      rejection("order_changed"),
    );
    assert.equal((await savedTurns(f.workspaceId)).length, 1);
    const history = await assistant.history(f.principal, f.workspaceId, f.thread.id);

    assert.deepEqual(history.messages, [legacy.userMessage]);

    const next = await admission(f, "Next");

    assert.equal(next.receipt.acceptanceSequence, 2);
    assert.equal(next.receipt.previousMessageId, legacy.userMessage.id);
    await assert.rejects(
      assistant.exportAdmission(next.execution, { ...next.receipt, previousMessageId: null }),
      rejection("order_changed"),
    );
    await assistant.exportAdmission(next.execution, next.receipt);
    const replay = await assistant.prepareAdmission(f.principal, next.input);

    assert.equal(replay.acceptanceSequence, 2);
    assert.equal(replay.previousMessageId, legacy.userMessage.id);
  });

  void it("preserves legacy retry receipts and rejects new preparation while legacy work is active", async () => {
    const f = await fixture();
    const turnId = randomUUID();
    const input = { workspaceId: f.workspaceId, threadId: f.thread.id, turnId, text: "Legacy" };
    const legacy = await assistant.requestTurnReceipt(
      f.principal,
      f.workspaceId,
      f.thread.id,
      turnId,
      input.text,
      policy,
    );
    const prepared = await assistant.prepareAdmission(f.principal, input);

    assert.deepEqual(prepared.existing, { ...legacy, replayed: true });
    await assert.rejects(
      assistant.prepareAdmission(f.principal, { ...input, turnId: randomUUID() }),
      code("conflict"),
    );
    await assistant.beginTurn(f.workspaceId, turnId);
    await assert.rejects(
      assistant.prepareAdmission(f.principal, { ...input, turnId: randomUUID() }),
      code("conflict"),
    );
    const other = await assistant.openThread(f.principal, f.workspaceId, randomUUID(), f.note.id);

    await assert.rejects(
      assistant.prepareAdmission(f.principal, { ...input, threadId: other.id }),
      code("command_reused"),
    );
  });

  void it("denies another member's thread and a cross-workspace execution", async () => {
    const f = await fixture();
    const a = await admission(f);
    const peer = await workspace();

    await db.insert(workspaceMemberships).values({
      workspaceId: f.workspaceId,
      userId: peer.principal.id,
    });
    await assert.rejects(assistant.prepareAdmission(peer.principal, a.input), code("not_found"));
    await assert.rejects(
      assistant.authorizeThread(peer.principal, f.workspaceId, f.thread.id),
      code("not_found"),
    );
    await assert.rejects(
      assistant.exportAdmission({ ...a.execution, principal: peer.principal }, a.receipt),
      rejection("scope_missing"),
    );
    await assert.rejects(
      assistant.exportAdmission({ ...a.execution, workspaceId: peer.workspaceId }, a.receipt),
      rejection("access_lost"),
    );
    assert.deepEqual(await savedTurns(f.workspaceId), []);
    assert.deepEqual(await savedTurns(peer.workspaceId), []);
  });

  void it("rolls back an export's turn when message persistence fails, then accepts the exact retry", async () => {
    const f = await fixture();
    const a = await admission(f);

    await sql.unsafe(
      `alter table assistant_messages add constraint test_fail_admission_message check (workspace_id <> '${f.workspaceId}'::uuid)`,
    );

    try {
      await assert.rejects(
        assistant.exportAdmission(a.execution, a.receipt),
        (error: unknown) =>
          error instanceof Error &&
          error.cause instanceof Error &&
          "code" in error.cause &&
          error.cause.code === "23514",
      );
    } finally {
      await sql`alter table assistant_messages drop constraint test_fail_admission_message`;
    }

    assert.deepEqual(await savedTurns(f.workspaceId), []);
    assert.equal((await assistant.exportAdmission(a.execution, a.receipt)).status, "running");
    const [message] = await db
      .select()
      .from(assistantMessages)
      .where(eq(assistantMessages.workspaceId, f.workspaceId));

    assert.equal(message?.sequence, a.receipt.acceptanceSequence);
    assert.equal(message?.id, a.receipt.userMessage.id);
  });

  void it("rechecks live membership and note deletion for preparation, authorization and new/replayed exports", async () => {
    for (const lifecycle of ["revoked", "deleted"] as const) {
      for (const exported of [false, true]) {
        const f = await fixture();
        const a = await admission(f);

        if (exported) {
          await assistant.exportAdmission(a.execution, a.receipt);
        }

        if (lifecycle === "revoked") {
          await db
            .update(workspaceMemberships)
            .set({ revokedAt: new Date() })
            .where(
              and(
                eq(workspaceMemberships.workspaceId, f.workspaceId),
                eq(workspaceMemberships.userId, f.principal.id),
              ),
            );
        } else {
          await repository.deleteNote(f.principal, f.workspaceId, {
            id: f.note.id,
            expectedRevision: f.note.revision,
            commandId: randomUUID(),
          });
        }

        const rejected = code(lifecycle === "revoked" ? "forbidden" : "not_found");

        await assert.rejects(assistant.prepareAdmission(f.principal, a.input), rejected);
        await assert.rejects(
          assistant.authorizeThread(f.principal, f.workspaceId, f.thread.id),
          rejected,
        );
        await assert.rejects(
          assistant.exportAdmission(a.execution, a.receipt),
          rejection(lifecycle === "revoked" ? "access_lost" : "scope_missing"),
        );
        assert.equal((await savedTurns(f.workspaceId)).length, exported ? 1 : 0);
      }
    }
  });

  void it("rejects preparation and authorization after workspace deletion", async () => {
    const f = await fixture();
    const a = await admission(f);

    await db
      .update(workspaces)
      .set({ deletedAt: new Date() })
      .where(eq(workspaces.id, f.workspaceId));

    await assert.rejects(assistant.prepareAdmission(f.principal, a.input), code("forbidden"));
    await assert.rejects(
      assistant.authorizeThread(f.principal, f.workspaceId, f.thread.id),
      code("forbidden"),
    );
  });

  void it("waits for concurrent revocation/deletion and rejects its newly stale preparation and export", async () => {
    for (const lifecycle of ["revoked", "deleted"] as const) {
      const f = await fixture();
      const a = await admission(f);
      let attempts: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);

      await sql
        .begin(async (writer) => {
          const [holder] = await writer<{ pid: number }[]>`select pg_backend_pid() as pid`;

          assert.ok(holder);

          if (lifecycle === "revoked") {
            await writer`update workspace_memberships set revoked_at = now()
              where workspace_id = ${f.workspaceId} and user_id = ${f.principal.id}`;
          } else {
            await writer`update notes set deleted_at = now()
              where workspace_id = ${f.workspaceId} and id = ${f.note.id}`;
          }

          attempts = Promise.allSettled([
            assistant.prepareAdmission(f.principal, a.input),
            assistant.exportAdmission(a.execution, a.receipt),
          ]);
          const deadline = Date.now() + 2_000;
          let blocked = false;

          do {
            const waiters = await sql`
              select pid from pg_stat_activity where datname = current_database()
              and ${holder.pid}::int = any(pg_blocking_pids(pid))`;

            if (waiters.length === 2) {
              blocked = true;
              break;
            }

            await delay(10);
          } while (Date.now() < deadline);

          assert.ok(blocked, "preparation and export must wait on the live lifecycle lock");
        })
        .finally(() => attempts);

      const results = await attempts;

      assert.equal(results.length, 2);

      for (const [index, result] of results.entries()) {
        assert.equal(result.status, "rejected");

        if (result.status === "rejected") {
          assert.ok(
            index === 0
              ? code(lifecycle === "revoked" ? "forbidden" : "not_found")(result.reason)
              : rejection(lifecycle === "revoked" ? "access_lost" : "scope_missing")(result.reason),
          );
        }
      }

      assert.deepEqual(await savedTurns(f.workspaceId), []);
    }
  });

  void it("validates a safe terminal rejection projection while preserving the accepted receipt", async () => {
    const f = await fixture();
    const a = await admission(f);
    const terminalReceipt = {
      ...a.receipt,
      status: "failed" as const,
      error: ASSISTANT_ADMISSION_REJECTED_MESSAGE,
      updatedAt: "2026-12-01T00:01:00.000Z",
    };
    const parsed = assistantRejectedAdmissionSchema.parse({
      receipt: terminalReceipt,
      reason: "order_changed",
    });

    assert.deepEqual(parsed, { receipt: terminalReceipt, reason: "order_changed" });
    assert.deepEqual(parsed.receipt.userMessage, a.receipt.userMessage);
    assert.equal(parsed.receipt.acceptanceSequence, a.receipt.acceptanceSequence);
    assert.equal(parsed.receipt.previousMessageId, a.receipt.previousMessageId);
    assert.equal(
      assistantRejectedAdmissionSchema.safeParse({ ...parsed, receipt: a.receipt }).success,
      false,
    );
    assert.equal(
      assistantRejectedAdmissionSchema.safeParse({
        ...parsed,
        receipt: { ...terminalReceipt, error: "Raw database error" },
      }).success,
      false,
    );
    assert.deepEqual(await savedTurns(f.workspaceId), []);
  });
});
