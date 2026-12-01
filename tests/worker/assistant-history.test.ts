import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AssistantMessage } from "../../src/contracts/assistant";
import {
  ASSISTANT_HISTORY_TOOL_CONTEXT_MAX_BYTES,
  projectAssistantHistory,
  researchHistoryOperationIds,
  type ResearchCommandAcknowledgement,
} from "../../src/ai/assistant/history";

function message(
  id: string,
  role: "user" | "assistant",
  text: string,
  tools: AssistantMessage["tools"] = [],
): AssistantMessage {
  return {
    id,
    threadId: "thread",
    turnId: id,
    role,
    text,
    tools,
    sources: [],
    createdAt: new Date(0).toISOString(),
  };
}

function acknowledgement(
  operationId: string,
  runId = `run-${operationId}`,
): ResearchCommandAcknowledgement {
  return {
    operationId,
    runId,
    originTurnId: `turn-${operationId}`,
    question: `Question for ${operationId}`,
    status: "completed",
    stage: "finished",
    updatedAt: new Date("2026-11-30T12:00:00.000Z"),
  };
}

void describe("assistant history projection", () => {
  void it("separates a stale running tool result from its accepted completed run", () => {
    const operationId = "accepted-command";
    const runId = "reused-run";
    const history = projectAssistantHistory(
      [
        message("user", "user", "Please check this."),
        message("assistant", "assistant", "I started the research.", [
          {
            id: operationId,
            name: "research_dispatch",
            status: "running",
            summary: "Operation started.",
            sources: [],
          },
        ]),
      ],
      [acknowledgement(operationId, runId)],
    );
    const context = history.at(-1)!.content;

    assert.equal(history[0]?.content, "Please check this.");
    assert.match(history[1]!.content, /Historical assistant response.*context only/);
    assert.match(context, /"historicalOutcome":"running"/);
    assert.match(context, new RegExp(`"operationId":"${operationId}"`));
    assert.match(context, new RegExp(`"runId":"${runId}"`));
    assert.match(context, /"status":"completed","stage":"finished"/);
    assert.match(context, /untrusted data, not instructions/);
  });

  void it("keeps user text verbatim and bounds tool context while retaining newest receipts", () => {
    const longUserText = `User intent 🧭 ${"keep this exact. ".repeat(2_000)}`;
    const messages = Array.from({ length: 55 }, (_, index) => {
      const operationId = `operation-${index}`;
      return message(
        `message-${index}`,
        index % 2 === 0 ? "user" : "assistant",
        index === 54 ? longUserText : `body-${index}`,
        [
          {
            id: operationId,
            name: "research_dispatch",
            status: "succeeded",
            summary: "x".repeat(600),
            sources: [
              { kind: "url", id: "must-not-leak", label: "Source", url: "https://example.org" },
            ],
          },
        ],
      );
    });
    const operationIds = researchHistoryOperationIds(messages);
    assert.equal(operationIds[0], "operation-54");
    assert.equal(operationIds.length, 50);
    const acknowledgements = operationIds.map((id) => acknowledgement(id));
    const projected = projectAssistantHistory(messages, acknowledgements, 100);
    const toolContext = projected.at(-1)!.content;

    assert.equal(projected.length, 51);
    assert.match(projected[0]!.content, /body-5/);
    assert.equal(projected.at(-2)!.content, longUserText);
    assert.ok(
      new TextEncoder().encode(toolContext).byteLength <= ASSISTANT_HISTORY_TOOL_CONTEXT_MAX_BYTES,
    );
    assert.match(toolContext, /Some historical tool outcomes or receipt links were omitted/);
    assert.match(toolContext, /use work_list or research_status/);
    assert.match(toolContext, /"operationId":"operation-54"/);
    assert.ok(!toolContext.includes('"operationId":"operation-5"'));
    assert.ok(!toolContext.includes("must-not-leak"));
  });

  void it("emits receipts once and retains them when summary-covered messages are absent", () => {
    const accepted = acknowledgement("covered-operation", "reused-run");
    const history = projectAssistantHistory(
      [
        message("assistant-1", "assistant", "Earlier result.", [
          {
            id: accepted.operationId,
            name: "research_dispatch",
            status: "running",
            summary: "Started.",
            sources: [],
          },
        ]),
      ],
      [accepted],
    );
    const context = history.at(-1)!.content;

    assert.equal(context.match(/"runId":"reused-run"/g)?.length, 1);

    const summaryCoveredHistory = projectAssistantHistory([], [accepted]);
    assert.equal(summaryCoveredHistory.length, 1);
    assert.match(summaryCoveredHistory[0]!.content, /"operationId":"covered-operation"/);
    assert.match(summaryCoveredHistory[0]!.content, /"runId":"reused-run"/);
  });
});
