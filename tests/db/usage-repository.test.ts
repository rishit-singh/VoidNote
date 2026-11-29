import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";
import { and, eq } from "drizzle-orm";

import { WorkspaceError } from "../../src/contracts/workspace";
import { createInferenceRepository } from "../../src/db/inference";
import { inferenceBudgets, inferenceRates, inferenceReceipts } from "../../src/db/inference-schema";
import { serviceBudgetOperations, serviceBudgets } from "../../src/db/service-budget-schema";
import { createServiceBudgetRepository } from "../../src/db/service-budgets";
import { createUsageRepository } from "../../src/db/usage";
import { inferenceUsage, serviceUsage } from "../../src/db/usage-schema";
import { db, setupDatabase, sql, teardownDatabase, workspace } from "./fixture";

await setupDatabase();
after(async () => {
  await sql`drop table if exists inference_usage`;
  await sql`drop table if exists service_usage`;
  await teardownDatabase();
});

const repository = createUsageRepository(db);
const conflict = (error: unknown) => error instanceof WorkspaceError && error.code === "conflict";

async function inferenceClaim() {
  const { workspaceId } = await workspace();
  return {
    workspaceId,
    requestId: randomUUID(),
    model: "test/model",
    inputTokenBound: 10,
    maxOutputTokens: 5,
  };
}

async function legacyInferenceClaim() {
  const claim = await inferenceClaim();
  const rateVersionId = randomUUID();
  const budgetId = randomUUID();
  await db.insert(inferenceRates).values({
    id: rateVersionId,
    provider: "test",
    model: claim.model,
    currency: "USD",
    inputMicroUsdPerMillionTokens: 1_000_000,
    outputMicroUsdPerMillionTokens: 1_000_000,
  });
  await db.insert(inferenceBudgets).values({
    workspaceId: claim.workspaceId,
    id: budgetId,
    rateVersionId,
    limitMicroUsd: 100,
    approvedAt: new Date(),
  });
  return { ...claim, budgetId, rateVersionId };
}

async function legacyServiceClaim() {
  const { workspaceId } = await workspace();
  const input = {
    workspaceId,
    provider: "firecrawl" as const,
    operationId: randomUUID(),
    budgetId: randomUUID(),
    maximumUnits: 2,
  };
  await db.insert(serviceBudgets).values({
    workspaceId,
    provider: input.provider,
    id: input.budgetId,
    limitUnits: 2,
    approvedAt: new Date(),
  });
  await createServiceBudgetRepository(db).reserve(input);
  return input;
}

void describe("usage receipts without monetary admission", () => {
  void it("participates in an owning transaction and rolls back its nested claim with it", async () => {
    const input = await inferenceClaim();
    await assert.rejects(
      db.transaction(async (tx) => {
        await createUsageRepository(tx).claimInference(input);
        throw new Error("injected owner rollback");
      }),
      /injected owner rollback/,
    );
    await repository.claimInference(input);
    await assert.rejects(repository.claimInference(input), conflict);
  });

  void it("admits exactly once without a rate or budget, preserving unknown usage", async () => {
    const input = await inferenceClaim();
    const attempts = await Promise.allSettled(
      Array.from({ length: 6 }, () => repository.claimInference(input)),
    );
    assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
    for (const result of attempts) {
      if (result.status === "rejected") assert.ok(conflict(result.reason));
    }
    const [receipt] = await db
      .select()
      .from(inferenceUsage)
      .where(eq(inferenceUsage.workspaceId, input.workspaceId));
    assert.equal(receipt?.inputTokens, null);
    assert.equal(receipt?.outputTokens, null);
    assert.equal(receipt?.settledAt, null);
  });

  void it("records above-estimate tokens exactly once and rejects conflicting late totals", async () => {
    const input = await inferenceClaim();
    await repository.claimInference(input);
    const actual = { ...input, inputTokens: 30, outputTokens: 20 };
    await Promise.all(Array.from({ length: 4 }, () => repository.recordInference(actual)));
    await assert.rejects(repository.recordInference({ ...actual, inputTokens: 31 }), conflict);
    await assert.rejects(repository.claimInference(input), conflict);
    const [receipt] = await db
      .select()
      .from(inferenceUsage)
      .where(eq(inferenceUsage.workspaceId, input.workspaceId));
    assert.equal(receipt?.inputTokens, 30);
    assert.equal(receipt?.outputTokens, 20);
    assert.ok(receipt?.settledAt);
  });

  void it("serializes old and new inference admission on the same request", async () => {
    const input = await legacyInferenceClaim();
    const attempts = await Promise.allSettled([
      repository.claimInference(input),
      createInferenceRepository(db).reserve(input),
    ]);
    assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(attempts.filter((result) => result.status === "rejected").length, 1);
    await assert.rejects(repository.claimInference(input), conflict);
    await assert.rejects(createInferenceRepository(db).reserve(input), conflict);
  });

  void it("settles historical inference without duplicating or removing its receipt", async () => {
    const input = await legacyInferenceClaim();
    await createInferenceRepository(db).reserve(input);
    await assert.rejects(repository.claimInference(input), conflict);
    const actual = { ...input, inputTokens: 200, outputTokens: 10 };
    await repository.recordInference(actual);
    await repository.recordInference(actual);
    await assert.rejects(repository.recordInference({ ...actual, outputTokens: 11 }), conflict);
    const [receipt] = await db
      .select()
      .from(inferenceReceipts)
      .where(eq(inferenceReceipts.workspaceId, input.workspaceId));
    assert.equal(receipt?.actualMicroUsd, 210);
    assert.equal(
      (
        await db
          .select()
          .from(inferenceUsage)
          .where(eq(inferenceUsage.workspaceId, input.workspaceId))
      ).length,
      0,
    );
  });

  void it("claims service operations without estimates and scopes identity to provider", async () => {
    const { workspaceId } = await workspace();
    const input = { workspaceId, operationId: randomUUID(), provider: "firecrawl" as const };
    const attempts = await Promise.all(
      Array.from({ length: 4 }, () => repository.claimService(input)),
    );
    assert.equal(attempts.filter((result) => result.status === "created").length, 1);
    assert.equal(attempts.filter((result) => result.status === "existing-held").length, 3);
    assert.equal(attempts[0]?.operation.maximumUnits, null);
    assert.equal(
      (await repository.claimService({ ...input, provider: "composio" })).status,
      "created",
    );
    await repository.recordService({ ...input, actualUnits: 300 });
    assert.equal((await repository.claimService(input)).status, "settled");
    assert.equal(
      (await repository.claimService({ ...input, provider: "composio" })).status,
      "existing-held",
    );
  });

  void it("records authoritative service totals above estimates, with idempotent conflicts", async () => {
    const { workspaceId } = await workspace();
    const input = {
      workspaceId,
      operationId: randomUUID(),
      provider: "composio" as const,
      maximumUnits: 1,
    };
    await repository.claimService(input);
    const actual = { ...input, actualUnits: 9 };
    await Promise.all(Array.from({ length: 4 }, () => repository.recordService(actual)));
    await assert.rejects(repository.recordService({ ...actual, actualUnits: 10 }), conflict);
    const result = await repository.claimService({ ...input, maximumUnits: 100 });
    assert.equal(result.status, "settled");
    assert.equal(result.operation.maximumUnits, 1);
    assert.equal(result.operation.actualUnits, 9);
  });

  void it("uses safe historical settlement for late service usage within its old maximum", async () => {
    const input = await legacyServiceClaim();
    assert.equal((await repository.claimService(input)).status, "existing-held");
    await repository.recordService({ ...input, actualUnits: 1 });
    const [budget] = await db
      .select()
      .from(serviceBudgets)
      .where(eq(serviceBudgets.workspaceId, input.workspaceId));
    assert.equal(budget?.reservedUnits, 0);
    assert.equal(budget?.settledUnits, 1);
    assert.equal((await repository.claimService(input)).status, "settled");
    assert.equal(
      (await db.select().from(serviceUsage).where(eq(serviceUsage.workspaceId, input.workspaceId)))
        .length,
      0,
    );
  });

  void it("retains legacy above-limit holds and records actuals in the new ledger", async () => {
    const input = await legacyServiceClaim();
    await repository.recordService({ ...input, actualUnits: 9 });
    await repository.recordService({ ...input, actualUnits: 9 });
    await assert.rejects(repository.recordService({ ...input, actualUnits: 1 }), conflict);
    await assert.rejects(
      createServiceBudgetRepository(db).settle({ ...input, actualUnits: 1 }),
      conflict,
    );
    const result = await repository.claimService(input);
    assert.equal(result.status, "settled");
    assert.equal(result.operation.actualUnits, 9);
    const [old] = await db
      .select()
      .from(serviceBudgetOperations)
      .where(
        and(
          eq(serviceBudgetOperations.workspaceId, input.workspaceId),
          eq(serviceBudgetOperations.operationId, input.operationId),
        ),
      );
    assert.equal(old?.actualUnits, null);
    const [budget] = await db
      .select()
      .from(serviceBudgets)
      .where(eq(serviceBudgets.workspaceId, input.workspaceId));
    assert.equal(budget?.reservedUnits, 2);
    assert.equal(budget?.settledUnits, 0);
  });

  void it("rejects fabricated usage and protects permanent claims against SQL mutation", async () => {
    const input = await inferenceClaim();
    await assert.rejects(
      repository.recordInference({ ...input, inputTokens: 0, outputTokens: 0 }),
      conflict,
    );
    await assert.rejects(
      repository.recordService({
        workspaceId: input.workspaceId,
        operationId: randomUUID(),
        provider: "firecrawl",
        actualUnits: 0,
      }),
      conflict,
    );
    await repository.claimInference(input);
    await assert.rejects(
      sql`delete from inference_usage where workspace_id = ${input.workspaceId}`,
    );
    await assert.rejects(
      sql`update inference_usage set model = 'changed' where workspace_id = ${input.workspaceId}`,
    );
    await repository.recordInference({ ...input, inputTokens: 0, outputTokens: 0 });
    await assert.rejects(
      sql`update inference_usage set input_tokens = 1 where workspace_id = ${input.workspaceId}`,
    );
    await assert.rejects(sql`truncate inference_usage`);
  });
});
