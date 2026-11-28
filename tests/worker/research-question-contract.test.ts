import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { researchAgentScopeSchema } from "../../src/contracts/research/agent";
import { requestResearchRunSchema } from "../../src/contracts/research/runs";

function request(question: string, subquestions: string[] = []) {
  return {
    workspaceId: randomUUID(),
    commandId: randomUUID(),
    question,
    subquestions,
    sourceUrls: ["https://example.org/evidence"],
  };
}

for (const length of [566, 2000]) {
  void test(`execution scope accepts an admitted ${length}-character main question in its persisted question list`, () => {
    const input = requestResearchRunSchema.parse(request("q".repeat(length), ["s".repeat(500)]));
    // The repository persists the main question first; operations.execution passes
    // these rows into the scope contract before creating the workflow.
    const questions = [input.question, ...input.subquestions].map((question) => ({
      id: randomUUID(),
      question,
    }));
    const scope = researchAgentScopeSchema.parse({
      runId: randomUUID(),
      workspaceId: input.workspaceId,
      actorId: randomUUID(),
      operationId: input.commandId,
      question: input.question,
      questions,
      noteId: null,
      personId: null,
      sourceUrls: input.sourceUrls,
      discoverSources: input.discoverSources,
      timeframe: { mode: "unspecified" },
    });

    assert.equal(scope.question, input.question);
    assert.deepEqual(scope.questions, questions);
    assert.equal(scope.questions[0]?.question.length, length);
    assert.equal(
      researchAgentScopeSchema.safeParse({
        ...scope,
        questions: [{ ...questions[0], question: "q".repeat(2001) }],
      }).success,
      false,
    );
  });
}

void test("public admission retains the main-question and subquestion bounds", () => {
  assert.equal(requestResearchRunSchema.safeParse(request("q".repeat(2001))).success, false);
  assert.equal(
    requestResearchRunSchema.safeParse(request("Valid main question", ["s".repeat(501)])).success,
    false,
  );
  const subquestions = Array.from({ length: 5 }, (_, index) => `Subquestion ${index}`);
  assert.equal(
    requestResearchRunSchema.safeParse(request("Valid main question", subquestions)).success,
    true,
  );
  assert.equal(
    requestResearchRunSchema.safeParse(
      request("Valid main question", [...subquestions, "One too many"]),
    ).success,
    false,
  );
});
