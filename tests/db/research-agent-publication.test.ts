import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, it } from "node:test";
import { eq } from "drizzle-orm";

import { pinResearchRunPolicy } from "../../src/config/research-runs";
import { publishReportInputSchema } from "../../src/contracts/research/agent";
import { requestResearchRunSchema } from "../../src/contracts/research/runs";
import { createResearchAgentOperationsRepository } from "../../src/db/research/agent-operations";
import { replayResearchAgentPublication } from "../../src/db/research/agent-publication";
import { createResearchRunsRepository } from "../../src/db/research/runs";
import { researchAgentOperations } from "../../src/db/research-agent-schema";
import { domainEvents, outbox } from "../../src/db/schema";
import type { ResearchRunEnvironment } from "../../src/server/research/environment";
import { createOperations } from "../../src/server/research/operations";
import { db, person, repository, setupDatabase, teardownDatabase, workspace } from "./fixture";

before(setupDatabase);
after(teardownDatabase);

void it("replays an exact publication after evidence expiry and profile edits without new writes", async (context) => {
  const connectionString = process.env.TEST_DATABASE_URL!;
  const url = new URL(connectionString);
  const env: ResearchRunEnvironment = {
    RESEARCH_ENABLED: "true",
    RESEARCH_AGENT_ENABLED: "true",
    HYPERDRIVE: {
      connectionString,
      host: url.hostname,
      ip: "127.0.0.1",
      port: Number(url.port || 5432),
      user: url.username,
      password: url.password,
      database: url.pathname.slice(1),
      connect() {
        throw new Error("This test uses the Postgres connection-string adapter.");
      },
    },
  };
  const member = await workspace();
  const inputPerson = person();
  await repository.savePerson(member.principal, member.workspaceId, inputPerson);
  const runs = createResearchRunsRepository(db);
  const services = createOperations(env);
  const policy = pinResearchRunPolicy(
    {
      version: "research-v1",
      promptVersion: "research-extract-v2",
      provider: "workers-ai",
      model: "isolated-publication-replay-test",
    },
    "research-workflow-v3",
  );
  const sourceUrl = "https://example.org/primary";
  const run = await runs.request(
    member.principal,
    requestResearchRunSchema.parse({
      workspaceId: member.workspaceId,
      commandId: randomUUID(),
      personId: inputPerson.id,
      expectedProfileRevision: 1,
      expectedContactRevision: 0,
      question: "Check the current role.",
      factRequests: [{ key: "role", question: "What is the current role?", maxAgeDays: 1 }],
      sourceUrls: [sourceUrl],
    }),
    policy,
  );
  const key = { workspaceId: member.workspaceId, runId: run.id };
  assert.equal(await services.beginRun(key), true);
  const { scope } = await services.execution(key);
  const text = "The guest is the director.";
  const source = {
    id: randomUUID(),
    requestedUrl: sourceUrl,
    url: sourceUrl,
    retrievedAt: new Date().toISOString(),
    digest: createHash("sha256").update(text).digest("hex"),
    text,
  };
  assert.equal(await runs.saveSource(key, source), true);
  const request = publishReportInputSchema.parse({
    answer: text,
    quality: "answered",
    stopReason: "evidence-sufficient",
    gaps: [],
    findings: [
      {
        questionId: scope.questions[0]!.id,
        outcome: "supported",
        statement: text,
        classification: "direct-evidence",
        explanation: "The primary source states the role.",
        citations: [
          {
            sourceId: source.id,
            url: sourceUrl,
            retrievedAt: source.retrievedAt,
            startOffset: 0,
            endOffset: text.length,
            excerpt: text,
          },
        ],
      },
    ],
  });
  const operationId = randomUUID();
  const receipt = await services.publishReport(scope, request, operationId);
  assert.deepEqual(receipt, { published: true, receiptId: operationId });

  async function publicationState() {
    return Promise.all([
      runs.loadWork(key),
      db
        .select()
        .from(researchAgentOperations)
        .where(eq(researchAgentOperations.workspaceId, key.workspaceId)),
      db.select().from(domainEvents).where(eq(domainEvents.workspaceId, key.workspaceId)),
      db.select().from(outbox).where(eq(outbox.workspaceId, key.workspaceId)),
    ]);
  }

  const committed = await publicationState();
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  context.mock.timers.tick(2 * 86_400_000);
  assert.ok(Date.now() - Date.parse(source.retrievedAt) > 86_400_000);
  assert.deepEqual(await services.publishReport(scope, request, operationId), receipt);
  assert.deepEqual(await publicationState(), committed);

  await repository.savePerson(member.principal, member.workspaceId, {
    ...inputPerson,
    commandId: randomUUID(),
    expectedRevision: 1,
    content: { ...inputPerson.content, displayName: "Edited guest identity" },
  });
  const afterEdit = await publicationState();
  assert.deepEqual(await services.publishReport(scope, request, operationId), receipt);
  // Canonical fingerprinting must survive JSONB's object-key order.
  const reordered = Object.fromEntries(Object.entries(request).reverse());
  assert.deepEqual(
    await replayResearchAgentPublication(db, { ...key, operationId }, reordered),
    receipt,
  );
  await assert.rejects(
    services.publishReport(scope, { ...request, answer: "A different answer." }, operationId),
    /another request/,
  );
  await assert.rejects(
    services.publishReport(scope, { ...request, stopReason: "limit-reached" }, operationId),
    /another request/,
  );
  assert.deepEqual(await publicationState(), afterEdit);

  const newOperationId = randomUUID();
  await assert.rejects(services.publishReport(scope, request, newOperationId));
  assert.equal(
    await createResearchAgentOperationsRepository(db).get({ ...key, operationId: newOperationId }),
    null,
  );
  assert.deepEqual(await publicationState(), afterEdit);
});
