/// <reference lib="dom" />

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";

import { InfiniteQueryObserver, type InfiniteData } from "@tanstack/react-query";

import type {
  AssistantHistory,
  AssistantMessage,
  AssistantSendReceipt,
  AssistantThread,
  AssistantTurn,
} from "../../src/contracts/assistant";
import { ASSISTANT_ADMISSION_REJECTED_MESSAGE } from "../../src/contracts/assistant/admission";
import type { ResearchBatch } from "../../src/contracts/research";
import { researchRunDetailSchema } from "../../src/contracts/research/runs";
import { ApiError } from "../../src/lib/api-error";
import { configureQueryIdentity, getQueryRuntime } from "../../src/lib/query-runtime";
import {
  assistantArtifactsQueryOptions,
  assistantHistoryQueryOptions,
  cancelAssistantTurn,
  refreshAssistantOutput,
  requestAssistantTurn,
} from "../../src/queries/assistant";
import { runResearchCommand } from "../../src/queries/research";
import { pendingAssistant, standaloneRecoveryThreadIds } from "../../src/stores/pending-assistant";
import { pendingResearch } from "../../src/stores/pending-research";

function fixture() {
  const descriptors = ["window", "localStorage", "sessionStorage"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
    },
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    },
  });
  const scope = { userId: randomUUID(), workspaceId: randomUUID(), noteId: randomUUID() };
  let identity = { userId: scope.userId, workspaceId: scope.workspaceId, epoch: 1 };
  configureQueryIdentity(() => identity);
  const runtime = getQueryRuntime();
  const recovery = pendingAssistant(scope);
  const thread: AssistantThread = {
    id: randomUUID(),
    noteId: scope.noteId,
    title: "Current note",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const prepare = async (text = "What did we decide?") => {
    recovery.setDraft(text);
    return recovery.prepare(thread.id, recovery.read().draft.generation);
  };
  const turn = (id: string, status: AssistantTurn["status"] = "queued"): AssistantTurn => ({
    id,
    threadId: thread.id,
    status,
    error: null,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  });
  const receipt = (
    command: { turnId: string; text: string },
    overrides: Partial<AssistantSendReceipt> = {},
  ): AssistantSendReceipt => ({
    ...turn(command.turnId),
    userMessage: {
      id: command.turnId,
      threadId: thread.id,
      turnId: command.turnId,
      role: "user",
      text: command.text,
      sources: [],
      tools: [],
      createdAt: thread.createdAt,
    },
    acceptanceSequence: 1,
    previousMessageId: null,
    replayed: false,
    ...overrides,
  });
  return {
    scope,
    runtime,
    recovery,
    values,
    thread,
    prepare,
    turn,
    receipt,
    switchAccount() {
      identity = { userId: randomUUID(), workspaceId: randomUUID(), epoch: identity.epoch + 1 };
      return getQueryRuntime();
    },
    restore() {
      runtime.queryClient.clear();
      getQueryRuntime().queryClient.clear();
      configureQueryIdentity(() => null);
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

void it("lost acceptance replays the exact persisted payload after reload and preserves a newer draft", async () => {
  const f = fixture();
  try {
    const command = await f.prepare("  Summarize the decision.  ");
    const payloads: unknown[] = [];
    let attempts = 0;
    const dependencies = {
      getRuntime: getQueryRuntime,
      open: () => Promise.resolve(f.thread),
      send: (
        _runtime: typeof f.runtime,
        input: { workspaceId: string; threadId: string; turnId: string; text: string },
      ) => {
        assert.deepEqual(pendingAssistant(f.scope).read().pending, command);
        payloads.push(input);
        if (++attempts === 1) return Promise.reject(new Error("lost response after acceptance"));
        return Promise.resolve(f.receipt(command, { replayed: true }));
      },
      notify: () => {},
    };
    await assert.rejects(requestAssistantTurn(command, dependencies), /lost response/);
    f.recovery.setDraft("A newer follow-up");
    const reloaded = pendingAssistant(f.scope);
    await requestAssistantTurn(reloaded.read().pending!, dependencies);
    assert.deepEqual(payloads, [
      {
        workspaceId: f.scope.workspaceId,
        threadId: f.thread.id,
        turnId: command.turnId,
        text: "Summarize the decision.",
      },
      payloads[0],
    ]);
    assert.equal(reloaded.read().pending, null);
    assert.equal(reloaded.read().draft.text, "A newer follow-up");
    const next = await reloaded.prepare(f.thread.id, reloaded.read().draft.generation);
    await reloaded.acknowledge(command);
    assert.equal(reloaded.read().pending?.turnId, next.turnId);
    assert.deepEqual(await reloaded.prepare(f.thread.id, "old-generation"), next);
  } finally {
    f.restore();
  }
});

void it("standalone recovery is isolated from note v1 drafts and retains exact thread commands", async () => {
  const f = fixture();
  try {
    f.recovery.setDraft("Note-specific draft");
    const standaloneScope = {
      userId: f.scope.userId,
      workspaceId: f.scope.workspaceId,
      noteId: null,
      threadId: randomUUID(),
    };
    const standalone = pendingAssistant(standaloneScope);
    standalone.setDraft("Ask about the workspace");
    const command = await standalone.prepare(
      standaloneScope.threadId,
      standalone.read().draft.generation,
    );

    const reloadedStandalone = pendingAssistant(standaloneScope);
    assert.deepEqual(reloadedStandalone.read().pending, command);
    assert.equal(reloadedStandalone.read().pending?.noteId, null);
    assert.equal(pendingAssistant(f.scope).read().draft.text, "Note-specific draft");
  } finally {
    f.restore();
  }
});

void it("switching standalone threads preserves independent drafts and exact pending IDs", async () => {
  const f = fixture();
  try {
    const workspaceScope = {
      userId: f.scope.userId,
      workspaceId: f.scope.workspaceId,
      noteId: null,
    };
    const firstThreadId = randomUUID();
    const secondThreadId = randomUUID();
    const first = pendingAssistant({ ...workspaceScope, threadId: firstThreadId });
    const second = pendingAssistant({ ...workspaceScope, threadId: secondThreadId });

    first.setDraft("Draft for first thread");
    second.setDraft("Draft for second thread");
    assert.equal(
      pendingAssistant({ ...workspaceScope, threadId: firstThreadId }).read().draft.text,
      "Draft for first thread",
    );
    assert.equal(
      pendingAssistant({ ...workspaceScope, threadId: secondThreadId }).read().draft.text,
      "Draft for second thread",
    );
    const firstCommand = await first.prepare(firstThreadId, first.read().draft.generation);
    const secondCommand = await second.prepare(secondThreadId, second.read().draft.generation);

    const reloadedFirst = pendingAssistant({ ...workspaceScope, threadId: firstThreadId });
    const reloadedSecond = pendingAssistant({ ...workspaceScope, threadId: secondThreadId });
    assert.deepEqual(reloadedFirst.read().pending, firstCommand);
    assert.deepEqual(reloadedSecond.read().pending, secondCommand);
    assert.notEqual(reloadedFirst.read().pending?.turnId, reloadedSecond.read().pending?.turnId);

    await reloadedFirst.acknowledge(firstCommand);
    reloadedFirst.setDraft("Edited first thread");
    assert.equal(reloadedSecond.read().pending?.turnId, secondCommand.turnId);
    assert.equal(reloadedSecond.read().draft.text, "");
    assert.equal(reloadedFirst.read().draft.text, "Edited first thread");
  } finally {
    f.restore();
  }
});

void it("rejects commands that target a different standalone recovery thread", async () => {
  const f = fixture();
  try {
    const workspaceScope = {
      userId: f.scope.userId,
      workspaceId: f.scope.workspaceId,
      noteId: null,
    };
    const threadId = randomUUID();
    const recovery = pendingAssistant({ ...workspaceScope, threadId });
    recovery.setDraft("Thread-specific draft");

    await assert.rejects(
      recovery.prepare(randomUUID(), recovery.read().draft.generation),
      /different conversation/,
    );
    assert.equal(recovery.read().pending, null);
    assert.throws(
      () =>
        recovery.prepareCancellation({
          threadId: randomUUID(),
          turnId: randomUUID(),
        }),
      /different conversation/,
    );
    assert.equal(recovery.read().draft.text, "Thread-specific draft");
  } finally {
    f.restore();
  }
});

void it("blocks recovery discovery on corrupt per-thread data without deleting the record", () => {
  const f = fixture();
  try {
    const threadId = randomUUID();
    const key = `voidnote:assistant:v2:${f.scope.userId}:${f.scope.workspaceId}:${threadId}`;
    const corruptRecord = "{malformed";
    f.values.set(key, corruptRecord);

    assert.throws(
      () =>
        standaloneRecoveryThreadIds({
          userId: f.scope.userId,
          workspaceId: f.scope.workspaceId,
        }),
      /local data was kept/,
    );
    assert.equal(f.values.get(key), corruptRecord);
  } finally {
    f.restore();
  }
});

void it("rejects persisted pending commands whose thread differs from their recovery key", () => {
  const f = fixture();
  try {
    const threadId = randomUUID();
    const key = `voidnote:assistant:v2:${f.scope.userId}:${f.scope.workspaceId}:${threadId}`;
    const raw = JSON.stringify({
      userId: f.scope.userId,
      workspaceId: f.scope.workspaceId,
      noteId: null,
      version: 2,
      threadId,
      draft: { text: "", generation: "" },
      pending: {
        userId: f.scope.userId,
        workspaceId: f.scope.workspaceId,
        noteId: null,
        threadId: randomUUID(),
        turnId: randomUUID(),
        text: "Do not replay from another thread",
        status: "pending",
        rejection: null,
      },
      cancellation: null,
    });
    f.values.set(key, raw);

    const recovery = pendingAssistant({
      userId: f.scope.userId,
      workspaceId: f.scope.workspaceId,
      noteId: null,
      threadId,
    });
    assert.throws(() => recovery.read(), /could not be restored/);
    assert.throws(
      () =>
        standaloneRecoveryThreadIds({
          userId: f.scope.userId,
          workspaceId: f.scope.workspaceId,
        }),
      /local data was kept/,
    );
    assert.equal(f.values.get(key), raw);
  } finally {
    f.restore();
  }
});

void it("concurrent replay deduplicates; a late acceptance after account change updates neither cache nor outgoing recovery", async () => {
  const f = fixture();
  try {
    const command = await f.prepare();
    let sendCount = 0;
    let notifyCount = 0;
    let resolve!: (turn: AssistantSendReceipt) => void;
    const dependencies = {
      getRuntime: getQueryRuntime,
      open: () => Promise.resolve(f.thread),
      send: () => {
        sendCount++;
        return new Promise<AssistantSendReceipt>((done) => {
          resolve = done;
        });
      },
      notify: () => {
        notifyCount++;
      },
    };
    const first = requestAssistantTurn(command, dependencies);
    const second = requestAssistantTurn(command, dependencies);
    await new Promise((done) => setImmediate(done));
    assert.equal(sendCount, 1);
    const nextRuntime = f.switchAccount();
    resolve(f.receipt(command));
    await Promise.all([first, second]);
    assert.equal(notifyCount, 0);
    assert.equal(f.runtime.queryClient.getQueryCache().getAll().length, 0);
    assert.equal(nextRuntime.queryClient.getQueryCache().getAll().length, 0);
    assert.equal(f.recovery.read().pending?.turnId, command.turnId);
    const other = pendingAssistant({ ...f.scope, userId: nextRuntime.identity!.userId });
    assert.equal(other.read().pending, null);
    assert.equal(other.read().draft.text, "");
    assert.throws(() => requestAssistantTurn(command, dependencies), /previous workspace session/);
  } finally {
    f.restore();
  }
});

void it("an account change while opening a thread prevents the send RPC", async () => {
  const f = fixture();
  try {
    const command = await f.prepare();
    let sent = false;
    await assert.rejects(
      requestAssistantTurn(command, {
        getRuntime: getQueryRuntime,
        open: () => {
          f.switchAccount();
          return Promise.resolve(f.thread);
        },
        send: () => {
          sent = true;
          return Promise.resolve(f.receipt(command));
        },
        notify: () => {},
      }),
      /previous workspace session/,
    );
    assert.equal(sent, false);
    assert.equal(f.recovery.read().pending?.turnId, command.turnId);
  } finally {
    f.restore();
  }
});

void it("definite rejection survives reload and cannot revive on retry; newer typing is retained", async () => {
  const f = fixture();
  try {
    const command = await f.prepare();
    f.recovery.setDraft("Keep this draft");
    await assert.rejects(
      requestAssistantTurn(command, {
        getRuntime: getQueryRuntime,
        open: () => Promise.resolve(f.thread),
        send: () => Promise.reject(new ApiError("Assistant is disabled.", 409)),
        notify: () => {},
      }),
      /disabled/,
    );
    const reloaded = pendingAssistant(f.scope);
    assert.equal(reloaded.read().pending?.status, "rejected");
    await assert.rejects(requestAssistantTurn(command), /no longer pending/);
    reloaded.dismissRejected(command.turnId);
    assert.equal(reloaded.read().draft.text, "Keep this draft");
    assert.equal(reloaded.read().pending, null);
  } finally {
    f.restore();
  }
});

void it("two accepted sends open once and merge exact user rows without healthy history or artifact invalidation", async () => {
  const f = fixture();
  try {
    const history = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
    const artifacts = assistantArtifactsQueryOptions(f.scope.workspaceId, f.scope.noteId);
    f.runtime.queryClient.setQueryData(artifacts.queryKey, []);
    let opens = 0;
    const notifications: boolean[] = [];
    const first = await f.prepare("First question");
    const firstReceipt = f.receipt(first);
    const send = async (command: typeof first, receipt: AssistantSendReceipt) =>
      requestAssistantTurn(command, {
        open: () => {
          opens++;
          return Promise.resolve(f.thread);
        },
        send: () => {
          assert.deepEqual(f.recovery.read().pending, command);
          return Promise.resolve(receipt);
        },
        notify: (_runtime, _scope, _thread, updated) => {
          notifications.push(!!updated);
        },
      });
    await send(first, firstReceipt);
    const savedReply: AssistantMessage = {
      ...firstReceipt.userMessage,
      id: randomUUID(),
      role: "assistant",
      text: "First answer",
    };
    f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(
      history.queryKey,
      (current) => ({
        ...current!,
        pages: [
          {
            ...current!.pages[0]!,
            messages: [firstReceipt.userMessage, savedReply],
            activeTurn: null,
            latestTurn: f.turn(first.turnId, "succeeded"),
          },
        ],
      }),
    );
    const second = await f.prepare("Second question");
    const secondReceipt = f.receipt(second, {
      acceptanceSequence: 3,
      previousMessageId: savedReply.id,
      userMessage: {
        ...f.receipt(second).userMessage,
        // Clocks and UUIDs cannot dictate SQL acceptance order.
        id: "00000000-0000-4000-8000-000000000000",
        createdAt: "2000-01-01T00:00:00.000Z",
      },
    });
    await send(second, secondReceipt);
    assert.equal(opens, 1);
    assert.deepEqual(notifications, [true, true]);
    assert.deepEqual(f.runtime.queryClient.getQueryData(history.queryKey)?.pages[0]?.messages, [
      firstReceipt.userMessage,
      savedReply,
      secondReceipt.userMessage,
    ]);
    assert.equal(
      f.runtime.queryClient.getQueryData(history.queryKey)?.pages[0]?.activeTurn?.id,
      second.turnId,
    );
    assert.equal(f.runtime.queryClient.getQueryState(history.queryKey)?.isInvalidated, false);
    assert.equal(f.runtime.queryClient.getQueryState(artifacts.queryKey)?.isInvalidated, false);
    assert.equal(f.recovery.read().pending, null);
  } finally {
    f.restore();
  }
});

for (const paginated of [false, true]) {
  void it(`a missed intervening turn triggers scoped gap recovery despite unchanged latestTurn (${paginated ? "paged" : "complete"} history)`, async () => {
    const f = fixture();
    try {
      const history = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
      const otherHistory = assistantHistoryQueryOptions(f.scope.workspaceId, randomUUID());
      const artifacts = assistantArtifactsQueryOptions(f.scope.workspaceId, f.scope.noteId);
      const first = f.receipt({ turnId: randomUUID(), text: "Previously observed question" });
      const reply: AssistantMessage = {
        ...first.userMessage,
        id: randomUUID(),
        role: "assistant",
        text: "Previously observed answer",
      };
      const page: AssistantHistory = {
        thread: f.thread,
        messages: [first.userMessage, reply],
        activeTurn: null,
        latestTurn: f.turn(first.id, "succeeded"),
        nextCursor: paginated ? "older" : null,
      };
      f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(history.queryKey, {
        pages: [page],
        pageParams: [null],
      });
      f.runtime.queryClient.setQueryData(otherHistory.queryKey, { pages: [], pageParams: [] });
      f.runtime.queryClient.setQueryData(artifacts.queryKey, []);
      const command = await f.prepare("Question after an unseen completed turn");
      const receipt = f.receipt(command, {
        acceptanceSequence: 5,
        // Another tab accepted and completed sequences 3/4, without this tab
        // observing either message or a changed latest-turn projection.
        previousMessageId: randomUUID(),
      });
      await requestAssistantTurn(command, {
        open: () => Promise.reject(new Error("Already verified")),
        send: () => Promise.resolve(receipt),
        notify: () => {},
      });
      assert.equal(f.recovery.read().pending, null);
      assert.deepEqual(f.runtime.queryClient.getQueryData(history.queryKey)?.pages, [page]);
      assert.equal(f.runtime.queryClient.getQueryState(history.queryKey)?.isInvalidated, true);
      assert.equal(
        f.runtime.queryClient.getQueryState(otherHistory.queryKey)?.isInvalidated,
        false,
      );
      assert.equal(f.runtime.queryClient.getQueryState(artifacts.queryKey)?.isInvalidated, false);
    } finally {
      f.restore();
    }
  });
}

void it("a historical replay merges once in its loaded page without regressing newer active or terminal turns", async () => {
  const f = fixture();
  try {
    const command = await f.prepare();
    const receipt = f.receipt(command, { replayed: true });
    const newer = f.turn(randomUUID(), "running");
    const terminal = f.turn(command.turnId, "succeeded");
    const history = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
    const pages: AssistantHistory[] = [
      { thread: f.thread, messages: [], activeTurn: newer, latestTurn: newer, nextCursor: "older" },
      {
        thread: f.thread,
        messages: [receipt.userMessage],
        activeTurn: null,
        latestTurn: terminal,
        nextCursor: null,
      },
    ];
    f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(history.queryKey, {
      pages,
      pageParams: [undefined, "older"],
    });
    await requestAssistantTurn(command, {
      open: () => {
        return Promise.reject(new Error("Verified history must skip open"));
      },
      send: () => Promise.resolve(receipt),
      notify: () => {},
    });
    assert.deepEqual(f.runtime.queryClient.getQueryData(history.queryKey)?.pages, pages);
    assert.equal(f.runtime.queryClient.getQueryState(history.queryKey)?.isInvalidated, false);
  } finally {
    f.restore();
  }
});

for (const cached of [false, true]) {
  void it(`an immediately archived receipt never enters canonical messages (${cached ? "existing" : "new"} history)`, async () => {
    const f = fixture();
    try {
      const command = await f.prepare("Accepted but not exportable");
      const receipt = f.receipt(command, {
        status: "failed",
        projection: "rejected",
        error: ASSISTANT_ADMISSION_REJECTED_MESSAGE,
      });
      const history = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
      if (cached) {
        f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(history.queryKey, {
          pages: [
            {
              thread: f.thread,
              messages: [],
              activeTurn: null,
              latestTurn: null,
              nextCursor: null,
            },
          ],
          pageParams: [null],
        });
      }
      f.recovery.setDraft("Keep the next draft");
      const result = await requestAssistantTurn(command, {
        open: () => Promise.resolve(f.thread),
        send: () => Promise.resolve(receipt),
        notify: () => {},
      });
      const page = f.runtime.queryClient.getQueryData(history.queryKey)?.pages[0];
      assert.equal(result.status, "failed");
      assert.deepEqual(page?.messages, []);
      assert.equal(page?.activeTurn, null);
      assert.equal(page?.latestTurn?.id, command.turnId);
      assert.equal(page?.latestTurn?.status, "failed");
      assert.equal(page?.latestRejectedAdmissionId, command.turnId);
      assert.equal(f.recovery.read().pending, null);
      assert.equal(f.recovery.read().draft.text, "Keep the next draft");
    } finally {
      f.restore();
    }
  });
}

void it("an archived replay preserves cached users until authoritative history resolves SQL commitment", async () => {
  const f = fixture();
  try {
    const command = await f.prepare("Earlier accepted request");
    const receipt = f.receipt(command, {
      replayed: true,
      status: "failed",
      projection: "rejected",
      error: ASSISTANT_ADMISSION_REJECTED_MESSAGE,
    });
    const newer = f.receipt({ turnId: randomUUID(), text: "Newer SQL user" });
    const older = f.receipt({ turnId: randomUUID(), text: "Previous SQL user" });
    const active = f.turn(newer.id, "running");
    const completedNewer = f.turn(newer.id, "succeeded");
    const history = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
    f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(history.queryKey, {
      pages: [
        {
          thread: f.thread,
          messages: [receipt.userMessage, newer.userMessage],
          activeTurn: active,
          latestTurn: active,
          nextCursor: "older",
        },
        {
          thread: f.thread,
          messages: [older.userMessage, receipt.userMessage],
          activeTurn: f.turn(command.turnId),
          latestTurn: f.turn(command.turnId),
          nextCursor: null,
        },
        {
          thread: f.thread,
          messages: [receipt.userMessage],
          activeTurn: f.turn(command.turnId),
          latestTurn: completedNewer,
          nextCursor: null,
        },
      ],
      pageParams: [null, "older", "oldest"],
    });
    await requestAssistantTurn(command, {
      send: () => Promise.resolve(receipt),
      notify: () => {},
    });
    const pages = f.runtime.queryClient.getQueryData(history.queryKey)!.pages;
    assert.deepEqual(pages[0]?.messages, [receipt.userMessage, newer.userMessage]);
    assert.deepEqual(pages[0]?.activeTurn, active);
    assert.deepEqual(pages[0]?.latestTurn, active);
    assert.deepEqual(pages[1]?.messages, [older.userMessage, receipt.userMessage]);
    assert.equal(pages[1]?.activeTurn, null);
    assert.equal(pages[1]?.latestTurn?.status, "failed");
    assert.deepEqual(pages[2]?.messages, [receipt.userMessage]);
    assert.equal(pages[2]?.activeTurn, null);
    assert.deepEqual(pages[2]?.latestTurn, completedNewer);
    assert.equal(f.runtime.queryClient.getQueryState(history.queryKey)?.isInvalidated, true);
    assert.equal(f.recovery.read().pending, null);
  } finally {
    f.restore();
  }
});

void it("a replay placement gap acknowledges despite failed background reads and preserves newer history", async () => {
  const f = fixture();
  try {
    const command = await f.prepare();
    const history = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
    const other = assistantHistoryQueryOptions(f.scope.workspaceId, randomUUID());
    const newer = f.turn(randomUUID(), "running");
    const page: AssistantHistory = {
      thread: f.thread,
      messages: [],
      activeTurn: newer,
      latestTurn: newer,
      nextCursor: "older",
    };
    f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(history.queryKey, {
      pages: [page],
      pageParams: [undefined],
    });
    f.runtime.queryClient.setQueryData(other.queryKey, { pages: [], pageParams: [] });
    const invalidate = f.runtime.queryClient.invalidateQueries.bind(f.runtime.queryClient);
    f.runtime.queryClient.invalidateQueries = async (filters) => {
      await invalidate({ ...filters, refetchType: "none" });
      throw new Error("History unavailable");
    };
    const accepted = await requestAssistantTurn(command, {
      send: () => Promise.resolve(f.receipt(command, { replayed: true })),
      notify: () => {},
    });
    assert.equal(accepted.id, command.turnId);
    assert.equal(f.recovery.read().pending, null);
    assert.deepEqual(f.runtime.queryClient.getQueryData(history.queryKey)?.pages, [page]);
    assert.equal(f.runtime.queryClient.getQueryState(history.queryKey)?.isInvalidated, true);
    assert.equal(f.runtime.queryClient.getQueryState(other.queryKey)?.isInvalidated, false);
  } finally {
    f.restore();
  }
});

void it("a completed replay with its user row but no saved reply requests scoped publication recovery", async () => {
  const f = fixture();
  try {
    const command = await f.prepare();
    const receipt = f.receipt(command, { replayed: true, status: "succeeded" });
    const history = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
    f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(history.queryKey, {
      pages: [
        {
          thread: f.thread,
          messages: [receipt.userMessage],
          activeTurn: f.turn(command.turnId),
          latestTurn: f.turn(command.turnId),
          nextCursor: null,
        },
      ],
      pageParams: [null],
    });
    await requestAssistantTurn(command, {
      send: () => Promise.resolve(receipt),
      notify: () => {},
    });
    const page = f.runtime.queryClient.getQueryData(history.queryKey)?.pages[0];
    assert.equal(page?.activeTurn, null);
    assert.equal(page?.latestTurn?.status, "succeeded");
    assert.deepEqual(page?.messages, [receipt.userMessage]);
    assert.equal(f.runtime.queryClient.getQueryState(history.queryKey)?.isInvalidated, true);
    assert.equal(f.recovery.read().pending, null);
  } finally {
    f.restore();
  }
});

void it("accepted-send notification failures are reported once by the shared query runtime", async () => {
  const f = fixture();
  const originalError = console.error;
  try {
    const diagnostics: string[] = [];
    console.error = (_label: unknown, record: { operation?: string }) => {
      if (record.operation) diagnostics.push(record.operation);
    };
    const command = await f.prepare();
    const invalidate = f.runtime.queryClient.invalidateQueries.bind(f.runtime.queryClient);
    f.runtime.queryClient.invalidateQueries = (filters) => {
      if (filters?.predicate) return invalidate(filters);
      return Promise.reject(new Error("Projection unavailable"));
    };
    const turn = await requestAssistantTurn(command, {
      open: () => Promise.resolve(f.thread),
      send: () => Promise.resolve(f.receipt(command)),
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(turn.id, command.turnId);
    assert.equal(f.recovery.read().pending, null);
    assert.deepEqual(diagnostics, ["query.invalidate"]);
  } finally {
    console.error = originalError;
    f.restore();
  }
});

void it("send receipt cancels a history read started during admission and cannot overwrite a later observed turn", async () => {
  const f = fixture();
  try {
    const command = await f.prepare();
    const history = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
    const page: AssistantHistory = {
      thread: f.thread,
      messages: [],
      activeTurn: null,
      latestTurn: null,
      nextCursor: null,
    };
    f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(history.queryKey, {
      pages: [page],
      pageParams: [undefined],
    });
    let complete!: (value: AssistantSendReceipt) => void;
    const sending = requestAssistantTurn(command, {
      send: () =>
        new Promise<AssistantSendReceipt>((resolve) => {
          complete = resolve;
        }),
      notify: () => {},
    });
    const newer = f.turn(randomUUID(), "running");
    const newerPage = { ...page, activeTurn: newer, latestTurn: newer };
    f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(history.queryKey, {
      pages: [newerPage],
      pageParams: [undefined],
    });
    let signal!: AbortSignal;
    let finishRead!: (value: { pages: AssistantHistory[]; pageParams: undefined[] }) => void;
    const read = f.runtime.queryClient.fetchQuery({
      queryKey: history.queryKey,
      staleTime: 0,
      queryFn: (context) => {
        signal = context.signal;
        return new Promise<{ pages: AssistantHistory[]; pageParams: undefined[] }>((resolve) => {
          finishRead = resolve;
        });
      },
    });
    complete(f.receipt(command));
    await sending;
    await read;
    assert.equal(signal.aborted, true);
    finishRead({ pages: [page], pageParams: [undefined] });
    assert.deepEqual(f.runtime.queryClient.getQueryData(history.queryKey)?.pages, [newerPage]);
    assert.equal(f.runtime.queryClient.getQueryState(history.queryKey)?.isInvalidated, true);
  } finally {
    f.restore();
  }
});

void it("corrupt or unavailable persistence blocks sending and leaves recoverable bytes untouched", async () => {
  const f = fixture();
  try {
    f.recovery.setDraft("Saved locally");
    const generation = f.recovery.read().draft.generation;
    const key = [...f.values.keys()][0]!;
    f.values.set(key, "{broken recovery");
    const reloaded = pendingAssistant(f.scope);
    assert.equal(reloaded.snapshot().status, "error");
    assert.equal(reloaded.snapshot(), reloaded.snapshot());
    await assert.rejects(reloaded.prepare(f.thread.id, generation));
    assert.equal(f.values.get(key), "{broken recovery");
    f.values.delete(key);
    f.recovery.setDraft("Retry persistence");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (storageKey: string) => f.values.get(storageKey) ?? null,
        setItem: () => {
          throw new Error("Storage full");
        },
      },
    });
    await assert.rejects(
      f.recovery.prepare(f.thread.id, f.recovery.read().draft.generation),
      /Storage full/,
    );
    assert.equal(f.recovery.read().pending, null);
  } finally {
    f.restore();
  }
});

void it("lost stop responses retain the exact cancellation across reload without touching a newer draft", async () => {
  const f = fixture();
  try {
    f.recovery.setDraft("Next question");
    const cancellation = { threadId: f.thread.id, turnId: randomUUID() };
    await assert.rejects(
      cancelAssistantTurn(f.scope, cancellation, {
        cancel: () => Promise.reject(new Error("Stop response lost")),
        notify: () => {},
      }),
      /Stop response lost/,
    );
    const recovered = pendingAssistant(f.scope).read().cancellation!;
    assert.deepEqual(recovered, cancellation);
    let sent: unknown;
    await cancelAssistantTurn(f.scope, recovered, {
      cancel: (_runtime, input) => {
        sent = input;
        return Promise.resolve(f.turn(input.turnId, "cancelled"));
      },
      notify: () => {},
    });
    assert.deepEqual(sent, {
      workspaceId: f.scope.workspaceId,
      turnId: cancellation.turnId,
      threadId: cancellation.threadId,
    });
    assert.equal(f.recovery.read().cancellation, null);
    assert.equal(f.recovery.read().draft.text, "Next question");
  } finally {
    f.restore();
  }
});

void it("research lost acceptance replays exact questions, URLs and pinned revisions while retaining newer input", async () => {
  const f = fixture();
  try {
    const scope = {
      userId: f.scope.userId,
      workspaceId: f.scope.workspaceId,
      personId: randomUUID(),
    };
    const recovery = pendingResearch(scope);
    recovery.setDraft({
      questions: "What is their current role?",
      urls: "https://example.test/person",
    });
    const command = recovery.prepare({
      kind: "request",
      input: {
        workspaceId: scope.workspaceId,
        requestId: randomUUID(),
        people: [
          {
            personId: scope.personId,
            expectedProfileRevision: 4,
            expectedContactRevision: 2,
            requestedFacts: [{ key: "role", question: "What is their current role?" }],
            sourceUrls: ["https://example.test/person"],
          },
        ],
      },
    });
    const batch: ResearchBatch = {
      id: randomUUID(),
      workspaceId: scope.workspaceId,
      status: "queued",
      items: [],
      createdAt: new Date().toISOString(),
    };
    const storageKey = `voidnote:research:v1:${scope.userId}:${scope.workspaceId}:${scope.personId}`;
    const saved = JSON.parse(f.values.get(storageKey)!) as Record<string, unknown>;
    saved.version = 1;
    delete saved.acceptedRunId;
    f.values.set(storageKey, JSON.stringify(saved));
    const sent: unknown[] = [];
    let attempts = 0;
    const dependencies = {
      notify: () => {},
      execute: (_runtime: typeof f.runtime, operation: typeof command.operation) => {
        assert.deepEqual(pendingResearch(scope).read().pending, command);
        sent.push(operation);
        return ++attempts === 1
          ? Promise.reject(new Error("lost research response"))
          : Promise.resolve(batch);
      },
    };
    await assert.rejects(
      runResearchCommand(scope, command, dependencies),
      /lost research response/,
    );
    recovery.setDraft({
      questions: "Keep this newer question",
      urls: "https://example.test/newer",
    });
    const reloaded = pendingResearch(scope);
    await runResearchCommand(scope, reloaded.read().pending!, dependencies);
    assert.deepEqual(sent, [command.operation, command.operation]);
    assert.equal(reloaded.read().pending, null);
    assert.equal(reloaded.read().draft.questions, "Keep this newer question");
    const retry = reloaded.prepare({
      kind: "retry",
      input: {
        workspaceId: scope.workspaceId,
        batchId: batch.id,
        personId: scope.personId,
        requestId: randomUUID(),
        expectedGeneration: 3,
      },
    });
    reloaded.acknowledge(command);
    assert.deepEqual(pendingResearch(scope).read().pending, retry);
  } finally {
    f.restore();
  }
});

void it("a late research acknowledgement after account change cannot erase outgoing recovery or populate the new account", async () => {
  const f = fixture();
  try {
    const scope = {
      userId: f.scope.userId,
      workspaceId: f.scope.workspaceId,
      personId: randomUUID(),
    };
    const recovery = pendingResearch(scope);
    const batchId = randomUUID();
    const command = recovery.prepare({
      kind: "cancel",
      input: { workspaceId: scope.workspaceId, batchId },
    });
    let resolve!: (batch: ResearchBatch) => void;
    let notifications = 0;
    const flight = runResearchCommand(scope, command, {
      execute: () =>
        new Promise<ResearchBatch>((done) => {
          resolve = done;
        }),
      notify: () => {
        notifications++;
      },
    });
    const runtime = f.switchAccount();
    resolve({
      id: batchId,
      workspaceId: scope.workspaceId,
      status: "cancelled",
      items: [],
      createdAt: new Date().toISOString(),
    });
    await flight;
    assert.equal(notifications, 0);
    assert.equal(recovery.read().pending?.id, command.id);
    assert.equal(
      pendingResearch({ ...scope, userId: runtime.identity!.userId }).read().pending,
      null,
    );
    assert.throws(() => runResearchCommand(scope, command), /previous workspace session/);
  } finally {
    f.restore();
  }
});

void it("profile run acknowledgement survives failed refresh and reload without losing exact fact intent", async () => {
  const f = fixture();
  try {
    const scope = {
      userId: f.scope.userId,
      workspaceId: f.scope.workspaceId,
      personId: randomUUID(),
    };
    const recovery = pendingResearch(scope);
    const command = recovery.prepare({
      kind: "request-run",
      input: {
        workspaceId: scope.workspaceId,
        commandId: randomUUID(),
        personId: scope.personId,
        question: "Check these facts.",
        subquestions: [],
        discoverSources: false,
        expectedProfileRevision: 4,
        expectedContactRevision: 2,
        sourceUrls: ["https://example.test/person"],
        factRequests: [{ key: "role", question: "What is their role?", maxAgeDays: 7 }],
      },
    });
    const run = researchRunDetailSchema.parse({
      id: command.id,
      workspaceId: scope.workspaceId,
      personId: scope.personId,
      noteId: null,
      question: "Check these facts.",
      status: "queued",
      stage: "queued",
      report: null,
      quality: null,
      findings: [],
      gaps: [],
      error: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    let attempts = 0;
    const sent: unknown[] = [];
    const dependencies = {
      execute: (_runtime: typeof f.runtime, operation: typeof command.operation) => {
        sent.push(operation);
        return ++attempts === 1 ? Promise.reject(new Error("lost response")) : Promise.resolve(run);
      },
      notify: () => Promise.reject(new Error("refresh unavailable")),
    };
    await assert.rejects(runResearchCommand(scope, command, dependencies), /lost response/);
    recovery.setDraft({ questions: "New draft", urls: "https://example.test/new" });
    const reloaded = pendingResearch(scope);
    await runResearchCommand(scope, reloaded.read().pending!, dependencies);
    assert.deepEqual(sent, [command.operation, command.operation]);
    assert.equal(reloaded.read().pending, null);
    assert.equal(reloaded.read().acceptedRunId, run.id);
    assert.equal(reloaded.read().draft.questions, "New draft");
    const afterReload = pendingResearch(scope);
    assert.equal(afterReload.read().acceptedRunId, run.id);
    afterReload.observeRun(randomUUID());
    assert.equal(afterReload.read().acceptedRunId, run.id);
    afterReload.observeRun(run.id);
    assert.equal(afterReload.read().acceptedRunId, null);
  } finally {
    f.restore();
  }
});

void it("terminal output merges exact SQL sources across history keys and pages without history or artifact refresh", async () => {
  const f = fixture();
  const nativeFetch = globalThis.fetch;
  try {
    const { trpc, queryClient } = f.runtime;
    const input = {
      workspaceId: f.scope.workspaceId,
      threadId: f.thread.id,
    };
    const history = trpc.assistant.history.infiniteQueryKey({ ...input, limit: 30 });
    const alternate = trpc.assistant.history.infiniteQueryKey({ ...input, limit: 10 });
    const otherHistory = trpc.assistant.history.infiniteQueryKey({
      workspaceId: f.scope.workspaceId,
      threadId: randomUUID(),
      limit: 30,
    });
    const artifacts = trpc.assistant.artifacts.queryKey({
      workspaceId: f.scope.workspaceId,
      noteId: f.scope.noteId,
    });
    const otherArtifacts = trpc.assistant.artifacts.queryKey({
      workspaceId: f.scope.workspaceId,
      noteId: randomUUID(),
    });
    const turn = f.turn(randomUUID(), "running");
    const newerTurn = f.turn(randomUUID(), "running");
    const message = {
      id: randomUUID(),
      threadId: f.thread.id,
      turnId: turn.id,
      role: "assistant",
      text: "Saved answer",
      tools: [],
      sources: [
        {
          kind: "transcript",
          id: randomUUID(),
          label: "Cited passage",
          revision: 7,
          noteId: f.scope.noteId,
          recordingId: randomUUID(),
          runId: randomUUID(),
          startSeconds: 12,
          endSeconds: 18,
        },
      ],
      createdAt: turn.createdAt,
    } satisfies AssistantMessage;
    const page = {
      thread: f.thread,
      messages: [],
      activeTurn: turn,
      nextCursor: "older",
    } satisfies AssistantHistory;
    const userMessage = { ...message, id: randomUUID(), role: "user" as const, text: "Question" };
    queryClient.setQueryData(history, {
      pages: [
        { ...page, activeTurn: newerTurn, latestTurn: newerTurn },
        { ...page, messages: [message], latestTurn: turn, nextCursor: null },
      ],
      pageParams: [null, "older"],
    });
    queryClient.setQueryData(alternate, {
      pages: [{ ...page, messages: [userMessage] }],
      pageParams: [null],
    });
    queryClient.setQueryData(otherHistory, { pages: [], pageParams: [] });
    queryClient.setQueryData(artifacts, []);
    queryClient.setQueryData(otherArtifacts, []);
    const requests: string[] = [];
    globalThis.fetch = (url) => {
      requests.push(url instanceof Request ? url.url : String(url));
      return Promise.resolve(Response.json({ result: { data: message } }));
    };
    await refreshAssistantOutput(
      {
        workspaceId: f.scope.workspaceId,
        noteId: f.scope.noteId,
        threadId: f.thread.id,
        turnId: turn.id,
        status: "succeeded",
      },
      f.runtime,
    );
    assert.equal(requests.length, 1);
    assert.match(requests[0]!, /assistant.outputMessage/);
    const result = queryClient.getQueryData<{ pages: AssistantHistory[] }>(history)!;
    assert.deepEqual(result.pages[0]!.activeTurn, newerTurn);
    assert.deepEqual(result.pages[0]!.latestTurn, newerTurn);
    assert.deepEqual(result.pages[1]!.messages, [message]);
    assert.equal(result.pages[1]!.activeTurn, null);
    assert.equal(result.pages[1]!.latestTurn?.status, "succeeded");
    assert.equal(result.pages.flatMap((entry) => entry.messages).length, 1);
    const alternatePage = queryClient.getQueryData<{ pages: AssistantHistory[] }>(alternate)!
      .pages[0]!;
    assert.deepEqual(alternatePage.messages, [userMessage, message]);
    assert.equal(alternatePage.activeTurn, null);
    assert.equal("latestTurn" in alternatePage, false);
    assert.equal(queryClient.getQueryState(history)?.isInvalidated, false);
    assert.equal(queryClient.getQueryState(artifacts)?.isInvalidated, false);
    assert.equal(queryClient.getQueryState(otherHistory)?.isInvalidated, false);
    assert.equal(queryClient.getQueryState(otherArtifacts)?.isInvalidated, false);
    globalThis.fetch = () =>
      Promise.resolve(
        Response.json({
          result: {
            data: {
              ...message,
              tools: [
                {
                  id: "saved-artifact",
                  name: "artifact_create",
                  status: "succeeded",
                  summary: "Saved",
                  sources: [],
                },
              ],
            },
          },
        }),
      );
    await refreshAssistantOutput(
      {
        ...input,
        noteId: f.scope.noteId,
        turnId: turn.id,
        status: "succeeded",
      },
      f.runtime,
    );
    assert.equal(queryClient.getQueryState(artifacts)?.isInvalidated, true);
    assert.equal(queryClient.getQueryState(otherArtifacts)?.isInvalidated, false);
    assert.equal(queryClient.getQueryState(history)?.isInvalidated, false);
    assert.equal(
      queryClient
        .getQueryData<{ pages: AssistantHistory[] }>(history)!
        .pages.flatMap((entry) => entry.messages).length,
      1,
    );
  } finally {
    globalThis.fetch = nativeFetch;
    f.restore();
  }
});

for (const clock of ["tie", "regression"] as const) {
  void it(`terminal replies follow their owning user without reordering SQL acceptance order on timestamp ${clock}`, async () => {
    const f = fixture();
    const nativeFetch = globalThis.fetch;
    try {
      const turn = f.turn(randomUUID(), "running");
      const options = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
      const user = {
        id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        threadId: f.thread.id,
        turnId: turn.id,
        role: "user" as const,
        text: "Question",
        tools: [],
        sources: [],
        createdAt: "2026-11-30T12:00:00.000Z",
      };
      const preceding = {
        ...user,
        id: randomUUID(),
        turnId: randomUUID(),
        text: "Earlier accepted",
      };
      const following = { ...user, id: randomUUID(), turnId: randomUUID(), text: "Later accepted" };
      const reply = {
        ...user,
        id: "00000000-0000-4000-8000-000000000000",
        role: "assistant" as const,
        text: "Exact saved reply",
        createdAt: clock === "tie" ? user.createdAt : "2026-11-30T11:59:00.000Z",
      };
      f.runtime.queryClient.setQueryData(options.queryKey, {
        pages: [
          {
            thread: f.thread,
            messages: [preceding, user, following],
            activeTurn: turn,
            latestTurn: turn,
            nextCursor: null,
          },
        ],
        pageParams: [null],
      });
      let requests = 0;
      globalThis.fetch = () => {
        requests++;
        return Promise.resolve(Response.json({ result: { data: reply } }));
      };
      const scope = {
        workspaceId: f.scope.workspaceId,
        noteId: f.scope.noteId,
        threadId: f.thread.id,
        turnId: turn.id,
        status: "succeeded" as const,
      };
      await refreshAssistantOutput(scope, f.runtime);
      await refreshAssistantOutput(scope, f.runtime);
      assert.deepEqual(f.runtime.queryClient.getQueryData(options.queryKey)?.pages[0]?.messages, [
        preceding,
        user,
        reply,
        following,
      ]);
      assert.equal(requests, 2);
      assert.equal(f.runtime.queryClient.getQueryState(options.queryKey)?.isInvalidated, false);
    } finally {
      globalThis.fetch = nativeFetch;
      f.restore();
    }
  });
}

void it("a reply whose owning user is missing leaves ordering untouched and invalidates only the scoped gap", async () => {
  const f = fixture();
  const nativeFetch = globalThis.fetch;
  try {
    const turn = f.turn(randomUUID(), "running");
    const options = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
    const other = assistantHistoryQueryOptions(f.scope.workspaceId, randomUUID());
    const page = {
      thread: f.thread,
      messages: [],
      activeTurn: turn,
      latestTurn: turn,
      nextCursor: null,
    };
    f.runtime.queryClient.setQueryData(options.queryKey, { pages: [page], pageParams: [null] });
    f.runtime.queryClient.setQueryData(other.queryKey, { pages: [], pageParams: [] });
    globalThis.fetch = () =>
      Promise.resolve(
        Response.json({
          result: {
            data: {
              id: randomUUID(),
              threadId: f.thread.id,
              turnId: turn.id,
              role: "assistant",
              text: "Saved reply",
              sources: [],
              tools: [],
              createdAt: turn.createdAt,
            },
          },
        }),
      );
    await refreshAssistantOutput(
      {
        workspaceId: f.scope.workspaceId,
        noteId: f.scope.noteId,
        threadId: f.thread.id,
        turnId: turn.id,
        status: "succeeded",
      },
      f.runtime,
    );
    assert.deepEqual(f.runtime.queryClient.getQueryData(options.queryKey)?.pages[0], page);
    assert.equal(f.runtime.queryClient.getQueryState(options.queryKey)?.isInvalidated, true);
    assert.equal(f.runtime.queryClient.getQueryState(other.queryKey)?.isInvalidated, false);
  } finally {
    globalThis.fetch = nativeFetch;
    f.restore();
  }
});

for (const status of ["failed", "interrupted"] as const) {
  void it(`${status} output without a message recovers the saved failure reason from scoped SQL history`, async () => {
    const f = fixture();
    const nativeFetch = globalThis.fetch;
    try {
      const turn = f.turn(randomUUID(), "running");
      const savedTurn = {
        ...turn,
        status,
        error: "The saved provider failure reason.",
        updatedAt: "2026-11-30T12:01:00.000Z",
      };
      const options = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
      const user = f.receipt({
        turnId: turn.id,
        text: "A valid SQL-backed failed question",
      }).userMessage;
      const page = {
        thread: f.thread,
        messages: [user],
        activeTurn: turn,
        latestTurn: turn,
        nextCursor: null,
      };
      f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(options.queryKey, {
        pages: [page, { thread: f.thread, messages: [user], activeTurn: turn, nextCursor: null }],
        pageParams: [null, "older"],
      });
      const requests: string[] = [];
      globalThis.fetch = (url) => {
        const path = url instanceof Request ? url.url : String(url);
        requests.push(path);
        return Promise.resolve(
          Response.json({
            result: {
              data: path.includes("assistant.outputMessage")
                ? null
                : {
                    ...page,
                    activeTurn: null,
                    latestTurn: savedTurn,
                  },
            },
          }),
        );
      };
      await refreshAssistantOutput(
        {
          workspaceId: f.scope.workspaceId,
          noteId: f.scope.noteId,
          threadId: f.thread.id,
          turnId: turn.id,
          status,
        },
        f.runtime,
      );
      assert.equal(requests.length, 2);
      assert.match(requests[1]!, /assistant.history/);
      for (const cached of f.runtime.queryClient.getQueryData(options.queryKey)!.pages) {
        assert.equal(cached.activeTurn, null);
        assert.deepEqual(cached.latestTurn, savedTurn);
        assert.deepEqual(cached.messages, [user]);
      }
    } finally {
      globalThis.fetch = nativeFetch;
      f.restore();
    }
  });
}

void it("terminal archive refresh removes only the rejected user, preserves SQL siblings, and stops its polling", async () => {
  const f = fixture();
  const nativeFetch = globalThis.fetch;
  try {
    const receipt = f.receipt({ turnId: randomUUID(), text: "Accepted pending export" });
    const active = f.turn(receipt.id, "running");
    const previous = f.receipt({ turnId: randomUUID(), text: "Earlier SQL message" }).userMessage;
    const next = f.receipt({ turnId: randomUUID(), text: "Later SQL message" }).userMessage;
    const failed = {
      ...active,
      status: "failed" as const,
      error: ASSISTANT_ADMISSION_REJECTED_MESSAGE,
    };
    const options = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
    const alternate = f.runtime.trpc.assistant.history.infiniteQueryKey({
      workspaceId: f.scope.workspaceId,
      threadId: f.thread.id,
      limit: 10,
    });
    const newerActive = f.turn(next.turnId, "running");
    const page: AssistantHistory = {
      thread: f.thread,
      messages: [previous, receipt.userMessage, next],
      activeTurn: active,
      latestTurn: active,
      nextCursor: "older",
    };
    f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(options.queryKey, {
      pages: [page, { ...page, messages: [previous, receipt.userMessage], nextCursor: null }],
      pageParams: [null, "older"],
    });
    f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(alternate, {
      pages: [{ ...page, activeTurn: newerActive, latestTurn: newerActive }],
      pageParams: [null],
    });
    globalThis.fetch = (url) => {
      const path = url instanceof Request ? url.url : String(url);
      return Promise.resolve(
        Response.json({
          result: {
            data: path.includes("assistant.outputMessage")
              ? null
              : {
                  ...page,
                  messages: [previous, next],
                  activeTurn: null,
                  latestTurn: failed,
                  latestRejectedAdmissionId: receipt.id,
                  rejectedAdmissionsRevision: "archive-rejected-1",
                },
          },
        }),
      );
    };
    await refreshAssistantOutput(
      {
        workspaceId: f.scope.workspaceId,
        threadId: f.thread.id,
        noteId: f.scope.noteId,
        turnId: receipt.id,
        status: "failed",
      },
      f.runtime,
    );
    const pages = f.runtime.queryClient.getQueryData(options.queryKey)!.pages;
    assert.deepEqual(pages[0]?.messages, [previous, next]);
    assert.deepEqual(pages[1]?.messages, [previous]);
    assert.ok(pages.every((item) => item.activeTurn === null));
    assert.ok(pages.every((item) => item.latestTurn?.status === "failed"));
    assert.equal(pages[0]?.rejectedAdmissionsRevision, "archive-rejected-1");
    assert.equal(pages[0]?.latestRejectedAdmissionId, receipt.id);
    const observer = new InfiniteQueryObserver(f.runtime.queryClient, options);
    assert.equal(typeof options.refetchInterval, "function");
    if (typeof options.refetchInterval === "function") {
      assert.equal(options.refetchInterval(observer.getCurrentQuery()), false);
    }
    observer.destroy();
    const newerPage =
      f.runtime.queryClient.getQueryData<InfiniteData<AssistantHistory>>(alternate)!.pages[0];
    assert.deepEqual(newerPage?.messages, [previous, next]);
    assert.deepEqual(newerPage?.activeTurn, newerActive);
    assert.deepEqual(newerPage?.latestTurn, newerActive);
  } finally {
    globalThis.fetch = nativeFetch;
    f.restore();
  }
});

void it("SQL commitment wins over a stale archive marker after a lost admission acknowledgement", async () => {
  const f = fixture();
  const nativeFetch = globalThis.fetch;
  try {
    const receipt = f.receipt({
      turnId: randomUUID(),
      text: "SQL committed before access was lost",
    });
    const active = f.turn(receipt.id, "running");
    const sibling = f.receipt({
      turnId: randomUUID(),
      text: "Independent SQL message",
    }).userMessage;
    const options = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
    const page: AssistantHistory = {
      thread: f.thread,
      messages: [receipt.userMessage, sibling],
      activeTurn: active,
      latestTurn: active,
      nextCursor: null,
    };
    f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(options.queryKey, {
      pages: [page],
      pageParams: [null],
    });
    globalThis.fetch = (url) => {
      const path = url instanceof Request ? url.url : String(url);
      return Promise.resolve(
        Response.json({
          result: {
            data: path.includes("assistant.outputMessage")
              ? null
              : {
                  ...page,
                  activeTurn: null,
                  latestTurn: {
                    ...active,
                    status: "failed",
                    error: ASSISTANT_ADMISSION_REJECTED_MESSAGE,
                  },
                  latestRejectedAdmissionId: receipt.id,
                  rejectedAdmissionsRevision: "lost-ack-archive",
                },
          },
        }),
      );
    };
    await refreshAssistantOutput(
      {
        workspaceId: f.scope.workspaceId,
        threadId: f.thread.id,
        noteId: f.scope.noteId,
        turnId: receipt.id,
        status: "failed",
      },
      f.runtime,
    );
    const current = f.runtime.queryClient.getQueryData(options.queryKey)!.pages[0];
    assert.deepEqual(current?.messages, [receipt.userMessage, sibling]);
    assert.equal(current?.activeTurn, null);
    assert.equal(current?.latestTurn?.status, "failed");
  } finally {
    globalThis.fetch = nativeFetch;
    f.restore();
  }
});

void it("a committed user on an older SQL page survives failure refresh when exact existence suppresses the rejection marker", async () => {
  const f = fixture();
  const nativeFetch = globalThis.fetch;
  try {
    const receipt = f.receipt({
      turnId: randomUUID(),
      text: "Committed user beyond the first page",
    });
    const active = f.turn(receipt.id, "running");
    const newer = f.receipt({ turnId: randomUUID(), text: "Newer SQL message" }).userMessage;
    const options = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
    const firstPage: AssistantHistory = {
      thread: f.thread,
      messages: [newer],
      activeTurn: active,
      latestTurn: active,
      nextCursor: "older-sql-messages",
    };
    f.runtime.queryClient.setQueryData<InfiniteData<AssistantHistory>>(options.queryKey, {
      pages: [firstPage, { ...firstPage, messages: [receipt.userMessage], nextCursor: null }],
      pageParams: [null, "older-sql-messages"],
    });
    globalThis.fetch = (url) => {
      const path = url instanceof Request ? url.url : String(url);
      return Promise.resolve(
        Response.json({
          result: {
            data: path.includes("assistant.outputMessage")
              ? null
              : {
                  ...firstPage,
                  activeTurn: null,
                  latestTurn: {
                    ...active,
                    status: "failed",
                    error: ASSISTANT_ADMISSION_REJECTED_MESSAGE,
                  },
                  rejectedAdmissionsRevision: "older-sql-commit",
                  // The full SQL existence check found the user beyond this page.
                  // Absence from these first-page messages is not a rejection marker.
                },
          },
        }),
      );
    };
    await refreshAssistantOutput(
      {
        workspaceId: f.scope.workspaceId,
        threadId: f.thread.id,
        noteId: f.scope.noteId,
        turnId: receipt.id,
        status: "failed",
      },
      f.runtime,
    );
    const current = f.runtime.queryClient.getQueryData(options.queryKey)!;
    assert.deepEqual(current.pages[0]?.messages, [newer]);
    assert.deepEqual(current.pages[1]?.messages, [receipt.userMessage]);
    assert.equal(current.pages[0]?.nextCursor, "older-sql-messages");
    assert.deepEqual(current.pageParams, [null, "older-sql-messages"]);
    assert.ok(current.pages.every((page) => page.activeTurn === null));
    assert.equal(current.pages[0]?.latestRejectedAdmissionId, undefined);
  } finally {
    globalThis.fetch = nativeFetch;
    f.restore();
  }
});

void it("terminal merge cancels reads begun before and during output lookup so stale active turns cannot return", async () => {
  const f = fixture();
  const nativeFetch = globalThis.fetch;
  try {
    const { queryClient, trpc } = f.runtime;
    const history = trpc.assistant.history.infiniteQueryKey({
      workspaceId: f.scope.workspaceId,
      threadId: f.thread.id,
      limit: 30,
    });
    const turn = f.turn(randomUUID(), "running");
    const stale = {
      pages: [
        {
          thread: f.thread,
          messages: [],
          activeTurn: turn,
          latestTurn: turn,
          nextCursor: null,
        },
      ],
      pageParams: [null],
    };
    queryClient.setQueryData(history, stale);
    const reads: Array<(value: typeof stale) => void> = [];
    const signals: AbortSignal[] = [];
    const read = () =>
      queryClient.fetchQuery({
        queryKey: history,
        staleTime: 0,
        queryFn: ({ signal }) => {
          signals.push(signal);
          return new Promise<typeof stale>((resolve) => reads.push(resolve));
        },
      });
    const firstRead = read();
    let finishOutput!: (response: Response) => void;
    globalThis.fetch = () =>
      new Promise<Response>((resolve) => {
        finishOutput = resolve;
      });
    const refresh = refreshAssistantOutput(
      {
        workspaceId: f.scope.workspaceId,
        threadId: f.thread.id,
        noteId: f.scope.noteId,
        turnId: turn.id,
        status: "cancelled",
      },
      f.runtime,
    );
    await firstRead;
    assert.equal(signals[0]?.aborted, true);
    await new Promise((done) => setImmediate(done));
    const secondRead = read();
    finishOutput(Response.json({ result: { data: null } }));
    await secondRead;
    assert.equal(signals[1]?.aborted, true);
    await refresh;
    for (const resolve of reads) resolve(stale);
    await new Promise((done) => setImmediate(done));
    const page = queryClient.getQueryData<{ pages: AssistantHistory[] }>(history)!.pages[0]!;
    assert.equal(page.activeTurn, null);
    assert.equal(page.latestTurn?.status, "cancelled");
    assert.equal(page.messages.length, 0);
  } finally {
    globalThis.fetch = nativeFetch;
    f.restore();
  }
});

void it("terminal output rejects mismatched message identity and cannot populate a later account", async () => {
  const f = fixture();
  const nativeFetch = globalThis.fetch;
  try {
    const scope = {
      workspaceId: f.scope.workspaceId,
      threadId: f.thread.id,
      noteId: f.scope.noteId,
      turnId: randomUUID(),
      status: "succeeded" as const,
    };
    const message: AssistantMessage = {
      id: randomUUID(),
      threadId: randomUUID(),
      turnId: scope.turnId,
      role: "assistant",
      text: "Wrong thread",
      sources: [],
      tools: [],
      createdAt: f.thread.createdAt,
    };
    globalThis.fetch = () => Promise.resolve(Response.json({ result: { data: message } }));
    await assert.rejects(refreshAssistantOutput(scope, f.runtime), /does not match/);
    let finishOutput!: (response: Response) => void;
    globalThis.fetch = () =>
      new Promise<Response>((resolve) => {
        finishOutput = resolve;
      });
    const refresh = refreshAssistantOutput(scope, f.runtime);
    await new Promise((done) => setImmediate(done));
    const next = f.switchAccount();
    finishOutput(Response.json({ result: { data: { ...message, threadId: f.thread.id } } }));
    await refresh;
    assert.equal(next.queryClient.getQueryCache().getAll().length, 0);
    assert.equal(f.runtime.queryClient.getQueryCache().getAll().length, 0);
  } finally {
    globalThis.fetch = nativeFetch;
    f.restore();
  }
});

void it("a missing successful SQL publication remains active and triggers explicit gap recovery", async () => {
  const f = fixture();
  const nativeFetch = globalThis.fetch;
  try {
    const turn = f.turn(randomUUID(), "running");
    const options = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
    f.runtime.queryClient.setQueryData(options.queryKey, {
      pages: [
        {
          thread: f.thread,
          messages: [],
          activeTurn: turn,
          latestTurn: turn,
          nextCursor: null,
        },
      ],
      pageParams: [null],
    });
    globalThis.fetch = () => Promise.resolve(Response.json({ result: { data: null } }));
    await assert.rejects(
      refreshAssistantOutput(
        {
          workspaceId: f.scope.workspaceId,
          threadId: f.thread.id,
          noteId: f.scope.noteId,
          turnId: turn.id,
          status: "succeeded",
        },
        f.runtime,
      ),
      /publication is not available/,
    );
    assert.equal(
      f.runtime.queryClient.getQueryData(options.queryKey)?.pages[0]?.activeTurn?.id,
      turn.id,
    );
    assert.equal(f.runtime.queryClient.getQueryState(options.queryKey)?.isInvalidated, true);
  } finally {
    globalThis.fetch = nativeFetch;
    f.restore();
  }
});

for (const completion of ["artifact_create", "succeeded", "cancelled", "failed"] as const) {
  void it(`history fallback refreshes artifacts on ${completion} without an artifact timer or socket`, async () => {
    const f = fixture();
    const nativeFetch = globalThis.fetch;
    try {
      const { queryClient, trpc } = f.runtime;
      const options = assistantHistoryQueryOptions(f.scope.workspaceId, f.thread.id);
      const artifacts = assistantArtifactsQueryOptions(f.scope.workspaceId, f.scope.noteId);
      const otherArtifacts = trpc.assistant.artifacts.queryKey({
        workspaceId: f.scope.workspaceId,
        noteId: randomUUID(),
      });
      const turn = f.turn(randomUUID(), "running");
      const previous = {
        thread: f.thread,
        messages: [],
        activeTurn: turn,
        latestTurn: turn,
        nextCursor: null,
      } satisfies AssistantHistory;
      queryClient.setQueryData(options.queryKey, { pages: [previous], pageParams: [null] });
      queryClient.setQueryData(artifacts.queryKey, []);
      queryClient.setQueryData(otherArtifacts, []);
      const page: AssistantHistory =
        completion === "artifact_create"
          ? {
              ...previous,
              messages: [
                {
                  id: randomUUID(),
                  threadId: f.thread.id,
                  turnId: turn.id,
                  role: "assistant",
                  text: "",
                  tools: [
                    {
                      id: "created-artifact",
                      name: "artifact_create",
                      status: "succeeded",
                      summary: "Saved",
                      sources: [],
                    },
                  ],
                  sources: [],
                  createdAt: turn.createdAt,
                },
              ],
            }
          : { ...previous, activeTurn: null, latestTurn: f.turn(turn.id, completion) };
      globalThis.fetch = () => Promise.resolve(Response.json({ result: { data: page } }));

      await queryClient.fetchInfiniteQuery(options);
      await new Promise((done) => setImmediate(done));

      assert.equal(queryClient.getQueryState(artifacts.queryKey)?.isInvalidated, true);
      assert.equal(queryClient.getQueryState(otherArtifacts)?.isInvalidated, false);
      assert.deepEqual(queryClient.getQueryData(options.queryKey)?.pages[0], page);
    } finally {
      globalThis.fetch = nativeFetch;
      f.restore();
    }
  });
}
