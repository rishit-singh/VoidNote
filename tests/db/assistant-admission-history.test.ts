import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";

import { readAssistantAdmissionHistory } from "../../src/ai/assistant/admission-history";
import type {
  AssistantHistory,
  AssistantSendReceipt,
  AssistantTurn,
} from "../../src/contracts/assistant";
import { ASSISTANT_ADMISSION_REJECTED_MESSAGE } from "../../src/contracts/assistant/admission";

function fixture() {
  const threadId = randomUUID();
  const turnId = randomUUID();
  const timestamp = "2026-12-01T00:00:00.123Z";
  const pending: AssistantSendReceipt = {
    id: turnId,
    threadId,
    status: "queued",
    error: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    userMessage: {
      id: randomUUID(),
      threadId,
      turnId,
      role: "user",
      text: "Accepted question",
      tools: [],
      sources: [],
      createdAt: timestamp,
    },
    acceptanceSequence: 1,
    previousMessageId: null,
    replayed: false,
  };
  const history: AssistantHistory = {
    thread: {
      id: threadId,
      noteId: null,
      title: "Conversation",
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    messages: [],
    activeTurn: null,
    latestTurn: null,
    latestAcceptanceSequence: 0,
    nextCursor: null,
  };

  return { pending, history };
}

void describe("assistant admission history composition", () => {
  void it("reads SQL only after the DO snapshot resolves, observing a commit between the stages", async () => {
    for (const localCleared of [false, true]) {
      const { pending, history } = fixture();
      const snapshot = Promise.withResolvers<{
        pending: AssistantSendReceipt | null;
        rejectedRevision: string | null;
      }>();
      const calls: string[] = [];
      let saved = history;
      const result = readAssistantAdmissionHistory({
        readAdmission: () => {
          calls.push("admission");
          return snapshot.promise;
        },
        readHistory: () => {
          calls.push("history");
          return Promise.resolve(saved);
        },
      });

      assert.deepEqual(calls, ["admission"]);
      // Export commits while the DO snapshot response is still in flight.
      saved = {
        ...history,
        messages: [
          pending.userMessage,
          {
            ...pending.userMessage,
            id: randomUUID(),
            role: "assistant",
            text: "Committed answer",
          },
        ],
        latestTurn: { ...pending, status: "succeeded" },
        latestAcceptanceSequence: pending.acceptanceSequence,
      };
      snapshot.resolve({
        pending: localCleared ? null : pending,
        rejectedRevision: "revision-after-export",
      });
      const merged = await result;

      assert.deepEqual(calls, ["admission", "history"]);
      assert.deepEqual(merged, {
        ...saved,
        rejectedAdmissionsRevision: "revision-after-export",
      });
    }
  });

  void it("keeps newer SQL turn B over an older local A and carries the rejection revision", async () => {
    const { pending, history } = fixture();
    const newer: AssistantTurn = { ...pending, id: randomUUID(), status: "running" };
    const saved: AssistantHistory = {
      ...history,
      latestTurn: newer,
      activeTurn: newer,
      latestAcceptanceSequence: pending.acceptanceSequence + 1,
    };
    const merged = await readAssistantAdmissionHistory({
      readAdmission: () => Promise.resolve({ pending, rejectedRevision: "revision-A" }),
      readHistory: () => Promise.resolve(saved),
    });

    assert.deepEqual(merged, { ...saved, rejectedAdmissionsRevision: "revision-A" });
  });

  void it("keeps SQL turn B when failed archive A has the same proposed acceptance sequence", async () => {
    const { pending, history } = fixture();
    const newer: AssistantTurn = { ...pending, id: randomUUID(), status: "running" };
    const saved: AssistantHistory = {
      ...history,
      latestTurn: newer,
      activeTurn: newer,
      latestAcceptanceSequence: pending.acceptanceSequence,
    };
    const merged = await readAssistantAdmissionHistory({
      readAdmission: () =>
        Promise.resolve({
          pending: {
            ...pending,
            status: "failed",
            error: ASSISTANT_ADMISSION_REJECTED_MESSAGE,
          },
          rejectedRevision: "failed-A",
        }),
      readHistory: () => Promise.resolve(saved),
    });

    assert.deepEqual(merged, { ...saved, rejectedAdmissionsRevision: "failed-A" });
  });

  void it("appends accepted unexported user input once and retains SQL pagination", async () => {
    const { pending, history } = fixture();
    const saved = { ...history, nextCursor: "older-SQL-page" };
    const readAdmission = () => Promise.resolve({ pending, rejectedRevision: null });
    const first = await readAssistantAdmissionHistory({
      readAdmission,
      readHistory: () => Promise.resolve(saved),
    });
    const again = await readAssistantAdmissionHistory({
      readAdmission,
      readHistory: () => Promise.resolve(first),
    });

    assert.deepEqual(first.messages, [pending.userMessage]);
    assert.equal(first.activeTurn?.id, pending.id);
    assert.equal(first.latestTurn?.id, pending.id);
    assert.equal(first.latestAcceptanceSequence, pending.acceptanceSequence);
    assert.equal(first.nextCursor, saved.nextCursor);
    assert.deepEqual(again, first);
    assert.deepEqual(saved.messages, []);
  });

  void it("exposes the latest archived failure without inserting its user message into the SQL chain", async () => {
    const { pending, history } = fixture();
    const failed: AssistantSendReceipt = {
      ...pending,
      status: "failed",
      projection: "rejected",
      error: ASSISTANT_ADMISSION_REJECTED_MESSAGE,
      updatedAt: "2026-12-01T00:01:00.000Z",
    };
    const merged = await readAssistantAdmissionHistory({
      readAdmission: () => Promise.resolve({ pending: failed, rejectedRevision: "failed-A" }),
      readHistory: (rejectedAdmissionId) => {
        assert.equal(rejectedAdmissionId, pending.id);
        return Promise.resolve({ ...history, latestRejectedAdmissionId: pending.id });
      },
    });

    assert.deepEqual(merged.messages, []);
    assert.equal(merged.activeTurn, null);
    assert.deepEqual(merged.latestTurn, failed);
    assert.equal(merged.latestAcceptanceSequence, failed.acceptanceSequence);
    assert.equal(merged.rejectedAdmissionsRevision, "failed-A");
    assert.equal(merged.latestRejectedAdmissionId, pending.id);
  });

  void it("preserves committed SQL input when a lost export acknowledgement later becomes an archive", async () => {
    const { pending, history } = fixture();
    const merged = await readAssistantAdmissionHistory({
      readAdmission: () =>
        Promise.resolve({
          pending: {
            ...pending,
            status: "failed",
            projection: "rejected",
            error: ASSISTANT_ADMISSION_REJECTED_MESSAGE,
          },
          rejectedRevision: "failed-after-lost-ack",
        }),
      readHistory: () =>
        Promise.resolve({
          ...history,
          messages: [pending.userMessage],
          latestTurn: pending,
          latestAcceptanceSequence: pending.acceptanceSequence,
        }),
    });
    assert.deepEqual(merged.messages, [pending.userMessage]);
    assert.equal(merged.latestRejectedAdmissionId, undefined);
  });

  void it("keeps every terminal SQL outcome over a same-ID local active receipt", async () => {
    for (const status of ["succeeded", "failed", "cancelled", "interrupted"] as const) {
      const { pending, history } = fixture();
      const saved: AssistantHistory = {
        ...history,
        messages: [pending.userMessage],
        latestTurn: { ...pending, status },
        latestAcceptanceSequence: pending.acceptanceSequence,
      };
      const merged = await readAssistantAdmissionHistory({
        readAdmission: () => Promise.resolve({ pending, rejectedRevision: "current-revision" }),
        readHistory: () => Promise.resolve(saved),
      });

      assert.deepEqual(merged, {
        ...saved,
        rejectedAdmissionsRevision: "current-revision",
      });
    }
  });

  void it("does not infer SQL absence from a paginated history page", async () => {
    const { pending, history } = fixture();
    const merged = await readAssistantAdmissionHistory({
      readAdmission: () =>
        Promise.resolve({
          pending: {
            ...pending,
            status: "failed",
            projection: "rejected",
            error: ASSISTANT_ADMISSION_REJECTED_MESSAGE,
          },
          rejectedRevision: "archived-older-turn",
        }),
      readHistory: (rejectedAdmissionId) => {
        assert.equal(rejectedAdmissionId, pending.id);
        // SQL found the accepted user on an older page and omitted the marker.
        return Promise.resolve({ ...history, nextCursor: "older-committed-input" });
      },
    });
    assert.equal(merged.latestRejectedAdmissionId, undefined);
    assert.equal(merged.nextCursor, "older-committed-input");
  });

  void it("returns SQL-only pagination when no admission snapshot is requested", async () => {
    const { pending, history } = fixture();
    const saved = { ...history, messages: [pending.userMessage], nextCursor: "older-page" };
    const merged = await readAssistantAdmissionHistory({
      readAdmission: () => Promise.resolve(null),
      readHistory: () => Promise.resolve(saved),
    });

    assert.deepEqual(merged, { ...saved, rejectedAdmissionsRevision: null });
  });

  void it("propagates admission read failures before attempting SQL history", async () => {
    const failure = new Error("Admission unavailable");
    let historyReads = 0;

    await assert.rejects(
      readAssistantAdmissionHistory({
        readAdmission: () => Promise.reject(failure),
        readHistory: () => {
          historyReads += 1;
          return Promise.resolve(fixture().history);
        },
      }),
      (error: unknown) => error === failure,
    );
    assert.equal(historyReads, 0);
  });
});
