import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, it } from "node:test";
import { pinResearchRunPolicy } from "../../src/config/research-runs";
import { requestResearchRunSchema } from "../../src/contracts/research/runs";
import {
  createContactResearchHistoryRepository,
  createResearchRepository,
  createResearchRunsRepository,
} from "../../src/db/research";
import { db, person, repository, setupDatabase, teardownDatabase, workspace } from "./fixture";

before(setupDatabase);
after(teardownDatabase);
const runs = createResearchRunsRepository(db);
const policy = pinResearchRunPolicy(
  {
    version: "research-v1",
    promptVersion: "research-extract-v2",
    provider: "workers-ai",
    model: "fixture",
  },
  "research-workflow-v3",
);

void it("persists eight keyed fact questions atomically and replays the original mapping", async () => {
  const scope = await workspace();
  const inputPerson = person();
  await repository.savePerson(scope.principal, scope.workspaceId, inputPerson);
  const input = requestResearchRunSchema.parse({
    workspaceId: scope.workspaceId,
    commandId: randomUUID(),
    personId: inputPerson.id,
    expectedProfileRevision: 1,
    expectedContactRevision: 0,
    question: "Check the requested facts.",
    sourceUrls: ["https://example.org/person"],
    factRequests: Array.from({ length: 8 }, (_, index) => ({
      key: `fact_${index}`,
      question: `What supports claim ${index}?`,
      maxAgeDays: index + 1,
    })),
  });
  const accepted = await runs.request(scope.principal, input, policy);
  assert.equal(accepted.factRequests.length, 8);
  assert.equal(new Set(accepted.factRequests.map((fact) => fact.questionId)).size, 8);
  const work = await runs.loadWork({ workspaceId: scope.workspaceId, runId: accepted.id });
  assert.equal(work?.questions.length, 8);
  assert.equal(work?.policy.maxQuestions, 8);
  assert.deepEqual(
    work?.questions.map((question) => question.factRequest),
    accepted.factRequests,
  );
  assert.deepEqual(work?.input.factRequests, input.factRequests);
  assert.deepEqual(await runs.request(scope.principal, input, null), accepted);
  const reused = await runs.request(scope.principal, { ...input, commandId: randomUUID() }, policy);
  assert.equal(reused.id, accepted.id);
  const changedSource = await runs.request(
    scope.principal,
    {
      ...input,
      commandId: randomUUID(),
      factRequests: input.factRequests!.map((fact) => ({ ...fact, maxAgeDays: 30 })),
    },
    policy,
  );
  assert.notEqual(changedSource.id, accepted.id);
  await assert.rejects(
    runs.request(
      scope.principal,
      {
        ...input,
        commandId: randomUUID(),
        summaryOrigin: { summaryId: randomUUID(), snapshotId: randomUUID(), targetKeys: ["guest"] },
      },
      policy,
    ),
    /summary source is no longer current/i,
  );
  const historical = await createResearchRepository(db, { acceptNewCommands: true }).request(
    scope.principal,
    {
      workspaceId: scope.workspaceId,
      requestId: randomUUID(),
      people: [
        {
          personId: inputPerson.id,
          expectedProfileRevision: 1,
          expectedContactRevision: 0,
          requestedFacts: [{ key: "legacy_role", question: "What is the historical role?" }],
          sourceUrls: ["https://example.org/person"],
        },
      ],
    },
    policy,
  );
  const history = await createContactResearchHistoryRepository(db).list(
    scope.principal,
    scope.workspaceId,
    inputPerson.id,
  );
  assert.equal(history.filter((entry) => entry.kind === "run").length, 2);
  assert.equal(history.filter((entry) => entry.kind === "batch").length, 1);
  assert.ok(history.some((entry) => entry.kind === "batch" && entry.batchId === historical.id));
  await repository.savePerson(scope.principal, scope.workspaceId, {
    ...inputPerson,
    commandId: randomUUID(),
    expectedRevision: 1,
    content: { ...inputPerson.content, displayName: "Updated identity" },
  });
  await assert.rejects(
    runs.request(scope.principal, { ...input, commandId: randomUUID() }, policy),
    /profile changed/i,
  );
  // Exact replay remains the historical acknowledgement after a later edit.
  assert.equal((await runs.request(scope.principal, input, null)).id, accepted.id);
  const refreshed = await runs.request(
    scope.principal,
    {
      ...input,
      commandId: randomUUID(),
      expectedProfileRevision: 2,
    },
    policy,
  );
  assert.notEqual(refreshed.id, accepted.id);
});
