import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";

import { researchPolicySchema } from "../../src/config/research";
import { pinResearchRunPolicy } from "../../src/config/research-runs";
import type { ResearchRunDetail, RequestResearchRun } from "../../src/contracts/research/runs";
import { researchRunListItem } from "../../src/contracts/research/runs";
import { createResearchRunsRepository } from "../../src/db/research/runs";
import { createAssistantRepository } from "../../src/db/assistant";
import { applicationEvents, eventDeliveries } from "../../src/db/activity-schema";
import { researchRunCommands } from "../../src/db/research-runs-schema";
import { serviceBudgetOperations, serviceBudgets } from "../../src/db/service-budget-schema";
import { createUsageRepository } from "../../src/db/usage";
import { serviceUsage } from "../../src/db/usage-schema";
import { workspaceMemberships } from "../../src/db/schema";
import * as schema from "../../src/db/schema";
import {
  db,
  note,
  person,
  repository as workspaceRepository,
  setupDatabase,
  sql,
  teardownDatabase,
  workspace,
} from "./fixture";

const runs = createResearchRunsRepository(db);

const directPolicy = pinResearchRunPolicy(
  researchPolicySchema.parse({
    version: "research-v1",
    promptVersion: "research-extract-v2",
    provider: "workers-ai",
    model: "isolated-research-test-model",
    budgetId: randomUUID(),
    rateVersionId: randomUUID(),
  }),
);

const discoveryPolicy = pinResearchRunPolicy(
  researchPolicySchema.parse({
    ...directPolicy,
    sourceProvider: "firecrawl",
    serviceBudgetId: randomUUID(),
    searchUnitBound: 10,
  }),
);

function request(
  workspaceId: string,
  overrides: Partial<RequestResearchRun> = {},
): RequestResearchRun {
  return {
    workspaceId,
    commandId: randomUUID(),
    question: "What evidence supports the requested claim?",
    subquestions: [],
    sourceUrls: ["https://example.org/evidence"],
    discoverSources: false,
    ...overrides,
  };
}

function report(
  answer: string,
  findings: ResearchRunDetail["findings"] = [],
): NonNullable<ResearchRunDetail["report"]> {
  return {
    version: "research-report-v1",
    answer,
    quality: findings.length ? "answered" : "insufficient-evidence",
    findings,
    gaps: [],
  };
}

async function acceptedRun(
  overrides: Partial<RequestResearchRun> = {},
  policy = directPolicy,
  existingScope?: Awaited<ReturnType<typeof workspace>>,
) {
  const scope = existingScope ?? (await workspace());
  const input = request(scope.workspaceId, overrides);
  const accepted = await runs.request(scope.principal, input, policy);
  return {
    ...scope,
    input,
    accepted,
    key: { workspaceId: scope.workspaceId, runId: accepted.id },
  };
}

before(setupDatabase);
after(teardownDatabase);

void describe("research-run repository persistence", () => {
  void it("rotates a failing oldest discovery past multiple pages and excludes settled ledger receipts", async () => {
    const ledger = createUsageRepository(db);
    const receipts = [];
    for (let i = 0; i < 7; i++) {
      const fixture = await acceptedRun({ discoverSources: true }, discoveryPolicy);
      await runs.claim(fixture.key);
      const discovery = (await runs.loadWork(fixture.key))!.discoveries[0]!;
      await runs.claimDiscovery(fixture.key, discovery.ordinal, "fixture query");
      await runs.markDiscoveryCompleted(fixture.key, discovery.ordinal, i, []);
      await runs.cancel(fixture.principal, fixture.workspaceId, fixture.accepted.id);
      // Pin all attempts ahead of wall time: progress must come from monotonic
      // per-row advancement, not clock resolution or time elapsed in the test.
      await sql`update research_run_discoveries set settlement_checked_at = '2100-01-01T00:00:00Z'
        where workspace_id = ${fixture.workspaceId} and run_id = ${fixture.accepted.id}`;
      const identity = {
        workspaceId: fixture.workspaceId,
        provider: "firecrawl" as const,
        operationId: discovery.operationId,
      };
      receipts.push(identity);
    }
    receipts.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
    for (const identity of receipts.slice(1)) {
      await ledger.claimService(identity);
    }
    const statements: string[] = [];
    const measured = createResearchRunsRepository(
      drizzle(sql, {
        schema,
        logger: { logQuery: (query) => statements.push(query) },
      }),
    );
    assert.equal((await measured.pendingDiscoverySettlement(50)).length, 7);
    assert.equal(statements.filter((query) => /^(select|update) /i.test(query)).length, 2);
    const attempted = new Set<string>();
    for (let page = 0; page < 4; page++) {
      statements.length = 0;
      const pending = await measured.pendingDiscoverySettlement(2);
      assert.equal(statements.filter((query) => /^(select|update) /i.test(query)).length, 2);
      for (const item of pending) {
        attempted.add(item.operationId);
        const settlement = ledger.recordService({
          workspaceId: item.workspaceId,
          provider: "firecrawl",
          operationId: item.operationId,
          actualUnits: item.creditsUsed!,
        });
        if (item.operationId === receipts[0]!.operationId) {
          await assert.rejects(settlement, /no matching claim/);
        } else {
          await settlement;
        }
      }
    }
    assert.equal(attempted.size, 7);
    assert.deepEqual(
      (await runs.pendingDiscoverySettlement(50)).map((row) => row.operationId),
      [receipts[0]!.operationId],
    );
    for (const identity of receipts.slice(1)) {
      const rows = await sql`select actual_units, settled_at from service_usage
        where workspace_id = ${identity.workspaceId} and operation_id = ${identity.operationId}`;
      assert.equal(rows.length, 1);
      assert.ok(rows[0]!.settled_at);
    }
  });

  void it("uses current service receipt precedence over historical budget settlement and retains unknown totals", async () => {
    for (const [current, historicalSettled, expectedPending] of [
      ["absent", true, false],
      ["settled", false, false],
      ["pending", true, true],
      ["conflicting", true, true],
      ["absent", false, true],
    ] as const) {
      const fixture = await acceptedRun({ discoverSources: true }, discoveryPolicy);
      await runs.claim(fixture.key);
      const discovery = (await runs.loadWork(fixture.key))!.discoveries[0]!;
      await runs.claimDiscovery(fixture.key, discovery.ordinal, "fixture query");
      await runs.markDiscoveryCompleted(fixture.key, discovery.ordinal, 3, []);
      const identity = {
        workspaceId: fixture.workspaceId,
        provider: "firecrawl" as const,
        operationId: discovery.operationId,
      };
      const budgetId = randomUUID();
      await db.insert(serviceBudgets).values({
        workspaceId: fixture.workspaceId,
        provider: "firecrawl",
        id: budgetId,
        limitUnits: 10,
        approvedAt: new Date(),
      });
      await db.insert(serviceBudgetOperations).values({
        ...identity,
        budgetId,
        maximumUnits: 10,
        actualUnits: historicalSettled ? 3 : null,
        settledAt: historicalSettled ? new Date() : null,
      });
      if (current !== "absent") {
        await db.insert(serviceUsage).values({
          ...identity,
          maximumUnits: 10,
          actualUnits: current === "conflicting" ? 2 : current === "settled" ? 3 : null,
          settledAt: current === "settled" || current === "conflicting" ? new Date() : null,
        });
      }
      assert.equal(
        (await runs.pendingDiscoverySettlement(50)).some(
          (row) => row.operationId === identity.operationId,
        ),
        expectedPending,
      );
      const unknown = (await runs.loadWork(fixture.key))!.discoveries[1]!;
      await runs.claimDiscovery(fixture.key, unknown.ordinal, "unknown total");
      await runs.markDiscoveryCompleted(fixture.key, unknown.ordinal, null, []);
      assert.equal(
        (await runs.pendingDiscoverySettlement(50)).some(
          (row) => row.operationId === unknown.operationId,
        ),
        false,
      );
    }
  });

  void it("projects browser lists/status without report evidence in two scoped selects", async () => {
    const fixture = await acceptedRun();
    await runs.claim(fixture.key);
    await runs.finish(fixture.key, {
      status: "completed",
      report: report("Saved narrative ".repeat(2_000)),
    });
    const detail = await runs.get(fixture.principal, fixture.workspaceId, fixture.accepted.id);
    const statements: string[] = [];
    const measured = createResearchRunsRepository(
      drizzle(sql, {
        schema,
        logger: {
          logQuery: (query) => {
            statements.push(query);
          },
        },
      }),
    );
    const filters = { status: "all" as const, limit: 20 };
    const items = await measured.listItems(fixture.principal, fixture.workspaceId, filters);
    assert.deepEqual(items, [researchRunListItem(detail)]);
    assert.equal(statements.filter((query) => query.startsWith("select ")).length, 2);
    assert.ok(statements.every((query) => !query.includes("research_run_findings")));
    assert.ok(statements.every((query) => !query.includes("research_run_questions")));
    assert.ok(JSON.stringify(items).length < JSON.stringify(detail).length / 10);
    assert.equal("report" in items[0]!, false);
    assert.equal("findings" in items[0]!, false);
    assert.equal(items[0]!.status, "completed");
    assert.equal(items[0]!.quality, "insufficient-evidence");

    statements.length = 0;
    assert.deepEqual(
      await measured.status(fixture.principal, fixture.workspaceId, fixture.accepted.id),
      items[0],
    );
    assert.equal(statements.filter((query) => query.startsWith("select ")).length, 2);
    assert.deepEqual(
      await runs.list(fixture.principal, fixture.workspaceId, filters),
      [detail],
      "Legacy list still includes the complete saved report.",
    );
    const stranger = await workspace();
    for (const read of [
      () => measured.listItems(stranger.principal, fixture.workspaceId, filters),
      () => measured.status(stranger.principal, fixture.workspaceId, fixture.accepted.id),
    ]) {
      await assert.rejects(read, (error: { code?: string }) => error.code === "forbidden");
    }
    await assert.rejects(
      measured.status(fixture.principal, fixture.workspaceId, randomUUID()),
      (error: { code?: string }) => error.code === "not_found",
    );
    await db
      .update(workspaceMemberships)
      .set({ revokedAt: new Date() })
      .where(eq(workspaceMemberships.userId, fixture.principal.id));
    await assert.rejects(
      measured.status(fixture.principal, fixture.workspaceId, fixture.accepted.id),
      (error: { code?: string }) => error.code === "forbidden",
    );
  });

  void it("replays exact command receipts and rejects command-ID payload reuse", async () => {
    const historical = pinResearchRunPolicy(directPolicy, "research-workflow-v3");
    const current = pinResearchRunPolicy({
      ...historical,
      investigatorPromptVersion: "fact-check-v1",
    });
    const fixture = await acceptedRun({}, historical);
    const replay = await runs.request(fixture.principal, fixture.input, null);

    assert.deepEqual(replay, fixture.accepted);
    assert.deepEqual(
      await runs.request(fixture.principal, fixture.input, current),
      fixture.accepted,
    );
    await assert.rejects(
      runs.request(
        fixture.principal,
        { ...fixture.input, question: "A different question with the same command ID." },
        current,
      ),
      (error: { code?: string }) => error.code === "conflict",
    );

    const receipts = await db
      .select()
      .from(researchRunCommands)
      .where(eq(researchRunCommands.workspaceId, fixture.workspaceId));
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.runId, fixture.accepted.id);
    const newCommand = () =>
      runs.request(fixture.principal, { ...fixture.input, commandId: randomUUID() }, current);
    const afterRollout = await newCommand();
    assert.notEqual(afterRollout.id, fixture.accepted.id);
    assert.equal((await newCommand()).id, afterRollout.id);
    const rollback = await runs.request(
      fixture.principal,
      { ...fixture.input, commandId: randomUUID() },
      historical,
    );
    assert.equal(
      rollback.id,
      fixture.accepted.id,
      "The newer intervening pin cannot hide a reusable run.",
    );
  });

  void it("reuses one active run for concurrent semantic requests with distinct command IDs", async () => {
    const scope = await workspace();
    const inputs = Array.from({ length: 8 }, () =>
      request(scope.workspaceId, {
        question: "  What evidence supports the requested claim?  ",
      }),
    );

    const accepted = await Promise.all(
      inputs.map((input) => runs.request(scope.principal, input, directPolicy)),
    );
    const runIds = new Set(accepted.map((run) => run.id));

    assert.equal(runIds.size, 1);
    const receipts = await db
      .select()
      .from(researchRunCommands)
      .where(eq(researchRunCommands.workspaceId, scope.workspaceId));
    assert.equal(receipts.length, inputs.length);
    assert.ok(receipts.every((receipt) => receipt.runId === accepted[0]?.id));
  });

  void it("supports person-free runs and keeps saved-source references run-private", async () => {
    const first = await acceptedRun();
    assert.equal(first.accepted.personId, null);
    const firstWork = await runs.loadWork(first.key);
    assert.equal(firstWork?.personName, null);

    const second = await acceptedRun(
      { question: "Can this run access another run's private source?" },
      directPolicy,
      first,
    );
    await runs.claim(first.key);
    await runs.claim(second.key);
    const sourceId = randomUUID();
    const retrievedAt = "2026-11-27T12:00:00.000Z";
    const sourceText = "A private saved source excerpt.";
    assert.equal(
      await runs.saveSource(first.key, {
        id: sourceId,
        requestedUrl: "https://example.org/evidence",
        url: "https://example.org/evidence",
        digest: randomUUID().replaceAll("-", "").padEnd(64, "0"),
        retrievedAt,
        text: sourceText,
      }),
      true,
    );

    const foreignCitation = {
      sourceId,
      url: "https://example.org/evidence",
      excerpt: sourceText,
      startOffset: 0,
      endOffset: sourceText.length,
      retrievedAt,
    };
    await assert.rejects(
      runs.finish(second.key, {
        status: "completed",
        report: report("This must not reference the other run's private source.", [
          {
            id: randomUUID(),
            questionId: randomUUID(),
            question: "Which source supports this?",
            outcome: "supported",
            statement: "A source-backed statement.",
            classification: "direct-evidence",
            explanation: "The text is explicitly present.",
            citations: [foreignCitation],
          },
        ]),
      }),
      /invalid source excerpt/i,
    );
    assert.equal(
      (await runs.get(second.principal, second.workspaceId, second.accepted.id)).status,
      "running",
    );
  });

  void it("reuses active work across later assistant requests and lists it in the requesting conversation", async () => {
    const scope = await workspace();
    const assistant = createAssistantRepository(db);
    const acceptedIds: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const thread = await assistant.openThread(
        scope.principal,
        scope.workspaceId,
        randomUUID(),
        null,
      );
      const turnId = randomUUID();
      await assistant.requestTurn(
        scope.principal,
        scope.workspaceId,
        thread.id,
        turnId,
        "Research the requested claim.",
        { version: 1, model: "fixture", maxSteps: 3 },
      );
      await assistant.beginTurn(scope.workspaceId, turnId);
      const accepted = await runs.request(
        scope.principal,
        request(scope.workspaceId),
        directPolicy,
        turnId,
      );
      acceptedIds.push(accepted.id);
      const tasks = await runs.list(scope.principal, scope.workspaceId, {
        threadId: thread.id,
        status: "active",
        limit: 6,
      });
      const compactTasks = await runs.listCompact(scope.principal, scope.workspaceId, {
        threadId: thread.id,
        status: "active",
        limit: 6,
      });
      assert.deepEqual(
        await runs.listItems(scope.principal, scope.workspaceId, {
          threadId: thread.id,
          status: "active",
          limit: 6,
        }),
        tasks.map(researchRunListItem),
      );
      assert.deepEqual(
        compactTasks.map(({ id, question, status, stage, gaps, error, updatedAt }) => ({
          id,
          question,
          status,
          stage,
          gaps,
          error,
          updatedAt,
        })),
        tasks.map(({ id, question, status, stage, gaps, error, updatedAt }) => ({
          id,
          question,
          status,
          stage,
          gaps,
          error,
          updatedAt,
        })),
      );
      assert.deepEqual(await runs.getStatus(scope.principal, scope.workspaceId, accepted.id), {
        id: tasks.find((task) => task.id === accepted.id)!.id,
        question: tasks.find((task) => task.id === accepted.id)!.question,
        status: "queued",
        stage: "queued",
        gaps: tasks.find((task) => task.id === accepted.id)!.gaps,
        error: null,
        updatedAt: tasks.find((task) => task.id === accepted.id)!.updatedAt,
      });
      assert.ok(tasks.some((task) => task.id === accepted.id));
      await assistant.completeTurn(scope.workspaceId, turnId, {
        text: "Accepted.",
        tools: [],
        sources: [],
      });
    }
    assert.equal(new Set(acceptedIds).size, 1);
  });

  void it("resolves bounded command receipts to the accepted run within the requesting thread", async () => {
    const scope = await workspace();
    const assistant = createAssistantRepository(db);
    const thread = await assistant.openThread(
      scope.principal,
      scope.workspaceId,
      randomUUID(),
      null,
    );
    const turnIds = [randomUUID(), randomUUID()];
    const acceptedRuns: ResearchRunDetail[] = [];
    const commandIds = [randomUUID(), randomUUID()];

    for (let index = 0; index < turnIds.length; index += 1) {
      const turnId = turnIds[index]!;
      await assistant.requestTurn(
        scope.principal,
        scope.workspaceId,
        thread.id,
        turnId,
        "Research the requested claim.",
        { version: 1, model: "fixture", maxSteps: 3 },
      );
      await assistant.beginTurn(scope.workspaceId, turnId);
      acceptedRuns.push(
        await runs.request(
          scope.principal,
          request(scope.workspaceId, { commandId: commandIds[index]! }),
          directPolicy,
          turnId,
        ),
      );
      await assistant.completeTurn(scope.workspaceId, turnId, {
        text: "Accepted.",
        tools: [],
        sources: [],
      });
    }

    assert.equal(acceptedRuns[1]?.id, acceptedRuns[0]?.id);
    const key = { workspaceId: scope.workspaceId, runId: acceptedRuns[0]!.id };
    assert.equal(await runs.claim(key), true);
    assert.equal(
      await runs.finish(key, {
        status: "completed",
        report: report("The accepted work completed."),
      }),
      true,
    );

    const acknowledgements = await runs.listCommandAcknowledgements(
      scope.principal,
      scope.workspaceId,
      thread.id,
      [commandIds[1]!, randomUUID()],
    );
    assert.equal(acknowledgements.length, 1);
    assert.deepEqual(acknowledgements[0], {
      operationId: commandIds[1],
      runId: acceptedRuns[0]!.id,
      originTurnId: turnIds[1],
      question: acceptedRuns[0]!.question,
      status: "completed",
      stage: "finished",
      updatedAt: acknowledgements[0]!.updatedAt,
    });
    assert.ok(acknowledgements[0].updatedAt instanceof Date);
    assert.deepEqual(
      await runs.listCommandAcknowledgements(scope.principal, scope.workspaceId, randomUUID(), [
        commandIds[1]!,
      ]),
      [],
    );
    const otherScope = await workspace();
    assert.deepEqual(
      await runs.listCommandAcknowledgements(
        otherScope.principal,
        otherScope.workspaceId,
        thread.id,
        [commandIds[1]!],
      ),
      [],
    );
  });

  void it("validates assistant artifacts against the exact saved research run, source and URL", async () => {
    const fixture = await acceptedRun();
    await runs.claim(fixture.key);
    const sourceId = randomUUID();
    const url = "https://example.org/saved-evidence";
    await runs.saveSource(fixture.key, {
      id: sourceId,
      requestedUrl: url,
      url,
      text: "A preserved public source.",
      digest: "d".repeat(64),
      retrievedAt: new Date().toISOString(),
    });
    const assistant = createAssistantRepository(db);
    const source = {
      kind: "url" as const,
      id: sourceId,
      researchRunId: fixture.accepted.id,
      url,
      label: "Saved public evidence",
    };
    const input = {
      operationId: randomUUID(),
      kind: "file" as const,
      noteId: null,
      name: "Research evidence",
      mediaType: "text/markdown" as const,
      content: "A preserved public source.",
      sources: [source],
    };
    const saved = await assistant.createArtifact(fixture.principal, fixture.workspaceId, input);
    assert.deepEqual(saved.sources, [source]);
    for (const invalid of [
      { ...source, id: randomUUID() },
      { ...source, researchRunId: randomUUID() },
      { ...source, url: "https://example.org/other-evidence" },
    ]) {
      await assert.rejects(
        assistant.createArtifact(fixture.principal, fixture.workspaceId, {
          ...input,
          operationId: randomUUID(),
          sources: [invalid],
        }),
        /research evidence is unavailable/i,
      );
    }
    const other = await workspace();
    await assert.rejects(
      assistant.createArtifact(other.principal, other.workspaceId, {
        ...input,
        operationId: randomUUID(),
      }),
      /research evidence is unavailable/i,
    );
  });

  void it("bounds reusable snapshots by age, actor scope and bytes", async () => {
    const fixture = await acceptedRun();
    await runs.claim(fixture.key);
    const freshId = randomUUID();
    for (const [id, age, digest] of [
      [freshId, 0, "e"],
      [randomUUID(), 10, "f"],
    ] as const) {
      const url = `https://example.org/snapshot/${id}`;
      await runs.saveSource(fixture.key, {
        id,
        requestedUrl: url,
        url,
        text: "A bounded public evidence snapshot.",
        digest: digest.repeat(64),
        retrievedAt: new Date(Date.now() - age * 86_400_000).toISOString(),
      });
    }
    await runs.finish(fixture.key, { status: "completed", report: report("Saved snapshots") });
    const filter = { maxSnapshotAgeDays: 7, maxBytes: 4000 };
    const fresh = await runs.reusableSources(fixture.principal, fixture.workspaceId, filter);
    assert.deepEqual(
      fresh.map((source) => source.id),
      [freshId],
    );
    assert.deepEqual(
      await runs.reusableSources(fixture.principal, fixture.workspaceId, {
        ...filter,
        maxBytes: 1,
      }),
      [],
    );
    const other = await workspace();
    await assert.rejects(
      runs.reusableSources(other.principal, fixture.workspaceId, filter),
      (error: { code?: string }) => error.code === "forbidden",
    );
    await db.insert(workspaceMemberships).values({
      workspaceId: fixture.workspaceId,
      userId: other.principal.id,
      role: "member",
    });
    assert.deepEqual(await runs.reusableSources(other.principal, fixture.workspaceId, filter), []);
  });

  void it("retains known discovery usage when cancellation commits before provider settlement", async () => {
    const fixture = await acceptedRun({ discoverSources: true, sourceUrls: [] }, discoveryPolicy);
    assert.equal(await runs.claim(fixture.key), true);
    const work = await runs.loadWork(fixture.key);
    const discovery = work?.discoveries[0];
    assert.ok(discovery);
    assert.deepEqual(await runs.claimDiscovery(fixture.key, discovery.ordinal, "primary query"), {
      operationId: discovery.operationId,
    });

    const cancelled = await runs.cancel(
      fixture.principal,
      fixture.workspaceId,
      fixture.accepted.id,
    );
    assert.equal(cancelled.status, "cancelled");
    assert.equal(await runs.markDiscoveryCompleted(fixture.key, discovery.ordinal, 7, []), true);

    const pending = await runs.pendingDiscoverySettlement(50);
    assert.ok(
      pending.some(
        (entry) => entry.operationId === discovery.operationId && entry.creditsUsed === 7,
      ),
    );
    assert.equal(
      (await runs.get(fixture.principal, fixture.workspaceId, fixture.accepted.id)).status,
      "cancelled",
    );
  });

  void it("keeps exact inference receipts recoverable after cancellation without reopening the run", async () => {
    const fixture = await acceptedRun();
    await runs.claim(fixture.key);
    const work = await runs.loadWork(fixture.key);
    const question = work!.questions[0]!;
    const claim = await runs.claimQuestionInference(fixture.key, question.id);
    assert.deepEqual(claim, { id: question.id, operationId: question.operationId });
    await runs.cancel(fixture.principal, fixture.workspaceId, fixture.accepted.id);
    const usage = { inputTokens: 25, outputTokens: 10 };
    assert.equal(
      await runs.saveInferenceResult(
        fixture.key,
        question.id,
        { outcome: "insufficient-evidence" },
        usage,
      ),
      true,
    );
    const pending = await runs.pendingInferenceSettlement(50);
    assert.ok(
      pending.some(
        (entry) => entry.operationId === question.operationId && entry.usage?.inputTokens === 25,
      ),
    );
    assert.equal(await runs.claimQuestionInference(fixture.key, question.id), null);
    await runs.settleQuestionInference(fixture.key, question.id);
    assert.equal(
      (await runs.pendingInferenceSettlement(50)).some(
        (entry) => entry.operationId === question.operationId,
      ),
      false,
    );
    assert.equal(
      (await runs.get(fixture.principal, fixture.workspaceId, fixture.accepted.id)).status,
      "cancelled",
    );
  });

  void it("does not silently substitute an edited person identity during research", async () => {
    const scope = await workspace();
    const profile = await workspaceRepository.savePerson(
      scope.principal,
      scope.workspaceId,
      person(),
    );
    const fixture = await acceptedRun({ personId: profile.id }, directPolicy, scope);
    await runs.claim(fixture.key);
    await workspaceRepository.savePerson(scope.principal, scope.workspaceId, {
      commandId: randomUUID(),
      id: profile.id,
      expectedRevision: profile.revision,
      content: { displayName: "Different identity", description: "" },
    });
    assert.equal(await runs.assertRunnable(fixture.key), false);
    assert.equal(
      await runs.finish(fixture.key, { status: "completed", report: report("Stale identity") }),
      false,
    );
    assert.equal(
      await runs.finish(fixture.key, { status: "failed", error: "identity_changed" }),
      true,
    );
    assert.equal(
      (await runs.get(scope.principal, scope.workspaceId, fixture.accepted.id)).status,
      "failed",
    );
  });

  void it("rechecks revoked membership and deleted-note fences at publication while retaining usage", async () => {
    for (const fence of ["membership", "note"] as const) {
      const scope = await workspace();
      const savedNote = await workspaceRepository.saveNote(
        scope.principal,
        scope.workspaceId,
        note(),
      );
      const fixture = await acceptedRun(
        {
          noteId: savedNote.id,
          discoverSources: true,
          sourceUrls: [],
        },
        discoveryPolicy,
        scope,
      );
      assert.equal(await runs.claim(fixture.key), true);
      const work = await runs.loadWork(fixture.key);
      const discovery = work?.discoveries[0];
      assert.ok(discovery);
      assert.deepEqual(await runs.claimDiscovery(fixture.key, discovery.ordinal, "primary query"), {
        operationId: discovery.operationId,
      });
      assert.equal(await runs.markDiscoveryCompleted(fixture.key, discovery.ordinal, 5, []), true);

      if (fence === "membership") {
        await db
          .update(workspaceMemberships)
          .set({ revokedAt: new Date() })
          .where(eq(workspaceMemberships.userId, scope.principal.id));
      } else {
        await workspaceRepository.deleteNote(scope.principal, scope.workspaceId, {
          commandId: randomUUID(),
          id: savedNote.id,
          expectedRevision: savedNote.revision,
        });
      }

      assert.equal(
        await runs.finish(fixture.key, {
          status: "completed",
          report: report("Fenced publication"),
        }),
        false,
      );
      const pending = await runs.pendingDiscoverySettlement(50);
      assert.ok(
        pending.some(
          (entry) => entry.operationId === discovery.operationId && entry.creditsUsed === 5,
        ),
      );
    }
  });

  void it("commits one immutable report and its notification event atomically", async () => {
    const fixture = await acceptedRun();
    assert.equal(await runs.claim(fixture.key), true);

    const publishedReport = report("A final, source-grounded answer.");
    const functionName = `test_research_event_failure_${randomUUID().replaceAll("-", "")}`;
    await sql.unsafe(`create function public.${functionName}() returns trigger
      language plpgsql as $$
      begin
        if NEW.workspace_id = '${fixture.workspaceId}'::uuid then
          raise exception 'injected research notification failure';
        end if;
        return NEW;
      end $$`);
    await sql.unsafe(
      `create trigger ${functionName} before insert on public.event_deliveries
       for each row execute function public.${functionName}()`,
    );
    try {
      await assert.rejects(
        runs.finish(fixture.key, { status: "completed", report: publishedReport }),
        (error: unknown) =>
          error instanceof Error &&
          String(error.cause).includes("injected research notification failure"),
      );
    } finally {
      await sql.unsafe(`drop trigger if exists ${functionName} on public.event_deliveries`);
      await sql.unsafe(`drop function if exists public.${functionName}()`);
    }

    const afterFailedPublish = await runs.get(
      fixture.principal,
      fixture.workspaceId,
      fixture.accepted.id,
    );
    assert.equal(afterFailedPublish.status, "running");
    assert.equal(afterFailedPublish.report, null);
    assert.equal(
      (
        await db
          .select()
          .from(applicationEvents)
          .where(eq(applicationEvents.workspaceId, fixture.workspaceId))
      ).length,
      0,
    );

    assert.equal(
      await runs.finish(fixture.key, { status: "completed", report: publishedReport }),
      true,
    );
    assert.equal(
      await runs.finish(fixture.key, {
        status: "completed",
        report: report("A conflicting second publication."),
      }),
      false,
    );

    const stored = await runs.get(fixture.principal, fixture.workspaceId, fixture.accepted.id);
    assert.deepEqual(stored.report, publishedReport);

    const events = await db
      .select()
      .from(applicationEvents)
      .where(eq(applicationEvents.workspaceId, fixture.workspaceId));
    const deliveries = await db
      .select()
      .from(eventDeliveries)
      .where(eq(eventDeliveries.workspaceId, fixture.workspaceId));
    assert.equal(events.length, 1);
    assert.equal(events[0]?.id, fixture.accepted.id);
    assert.equal(events[0]?.type, "research.completed");
    assert.equal(deliveries.length, 2);
    assert.ok(deliveries.every((delivery) => delivery.eventId === fixture.accepted.id));
    assert.deepEqual(deliveries.map((delivery) => delivery.subscriber).sort(), [
      "activity-v1",
      "research-memory-v1",
    ]);
  });

  void it("returns distinct matching runs when one run has multiple matching findings", async () => {
    const first = await acceptedRun({
      question: "A cardinality regression in saved research.",
      subquestions: [
        "How many duplicate matching findings are present?",
        "Which second statement matches the lookup?",
      ],
    });
    const second = await acceptedRun(
      {
        question: "A separate saved run matching the lookup.",
      },
      directPolicy,
      first,
    );

    for (const fixture of [first, second]) {
      assert.equal(await runs.claim(fixture.key), true);
      const work = await runs.loadWork(fixture.key);
      assert.ok(work);
      const matchingFindings = work.questions.map((question, index) => ({
        id: randomUUID(),
        questionId: question.id,
        question: question.question,
        outcome: "supported" as const,
        statement: `Distinctive cardinality phrase ${index}.`,
        classification: "direct-evidence" as const,
        explanation: "A saved statement matches the test query.",
        citations: [],
      }));
      for (const finding of matchingFindings) {
        assert.equal(
          await runs.saveQuestionFinding(fixture.key, finding.questionId, finding),
          true,
        );
      }
      assert.equal(
        await runs.finish(fixture.key, {
          status: "completed",
          report: report("Saved answer.", matchingFindings),
        }),
        true,
      );
    }

    const results = await runs.lookup(first.principal, first.workspaceId, {
      personIds: [],
      query: "distinctive cardinality phrase",
      limit: 2,
      includeActiveRuns: false,
    });
    assert.equal(results.length, 2);
    assert.deepEqual(
      new Set(results.map((candidate) => candidate.runId)),
      new Set([first.accepted.id, second.accepted.id]),
    );
  });
});
