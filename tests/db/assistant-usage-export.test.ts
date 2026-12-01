import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";
import { and, eq } from "drizzle-orm";

import { summaryPolicy } from "../../src/ai/runtime";
import { WorkspaceError } from "../../src/contracts/workspace";
import { createInferenceRepository } from "../../src/db/inference";
import { inferenceBudgets, inferenceRates, inferenceReceipts } from "../../src/db/inference-schema";
import {
  analysisJobs,
  notes,
  processingRuns,
  recordings,
  summaryInferenceBudgets,
  summaryInferenceReservations,
} from "../../src/db/schema";
import { createSummaryBudgetRepository } from "../../src/db/summary-budget";
import { type ClaimInference, createUsageRepository } from "../../src/db/usage";
import { inferenceUsage } from "../../src/db/usage-schema";
import { db, setupDatabase, teardownDatabase, workspace } from "./fixture";

await setupDatabase();
after(teardownDatabase);

const repository = createUsageRepository(db);
const conflict = (error: unknown) => error instanceof WorkspaceError && error.code === "conflict";

async function claim() {
  const { workspaceId } = await workspace();
  return {
    workspaceId,
    requestId: randomUUID(),
    model: "test/model",
    inputTokenBound: 10,
    maxOutputTokens: 5,
  };
}

async function receipt(input: ClaimInference) {
  const rows = await db
    .select()
    .from(inferenceUsage)
    .where(
      and(
        eq(inferenceUsage.workspaceId, input.workspaceId),
        eq(inferenceUsage.requestId, input.requestId),
      ),
    );
  assert.ok(rows.length <= 1);
  return rows[0];
}

async function oldInference() {
  const input = await claim();
  const rateVersionId = randomUUID();
  const budgetId = randomUUID();
  await db.insert(inferenceRates).values({
    id: rateVersionId,
    provider: "test",
    model: input.model,
    currency: "USD",
    inputMicroUsdPerMillionTokens: 1_000_000,
    outputMicroUsdPerMillionTokens: 1_000_000,
  });
  await db.insert(inferenceBudgets).values({
    workspaceId: input.workspaceId,
    id: budgetId,
    rateVersionId,
    limitMicroUsd: 100,
    approvedAt: new Date(),
  });
  return { ...input, budgetId, rateVersionId };
}

async function oldSummary() {
  const { workspaceId, principal } = await workspace();
  const noteId = randomUUID();
  const recordingId = randomUUID();
  const runId = randomUUID();
  const requestId = randomUUID();
  const budgetId = randomUUID();
  const model = "@cf/test/model";
  await db.insert(notes).values({
    workspaceId,
    id: noteId,
    title: "Historical usage",
    transcript: "",
    revision: 1,
  });
  await db.insert(recordings).values({
    workspaceId,
    id: recordingId,
    noteId,
    actorId: principal.id,
    sha256: "a".repeat(64),
    bytes: 20,
    mimeType: "audio/webm",
    durationSeconds: 20,
    objectKey: `${workspaceId}/recording`,
    status: "ready",
  });
  await db.insert(processingRuns).values({
    workspaceId,
    id: runId,
    noteId,
    recordingId,
    actorId: principal.id,
    config: { model: "test", transcriptionModel: "test" },
    status: "succeeded",
    transcriptGeneration: 1,
  });
  await db.insert(analysisJobs).values({
    workspaceId,
    id: requestId,
    commandId: requestId,
    noteId,
    runId,
    actorId: principal.id,
    status: "queued",
    source: { noteId, recordingId, runId, generation: 1 },
    policy: { ...summaryPolicy(model), budgetId },
  });
  await db.insert(summaryInferenceBudgets).values({
    id: budgetId,
    model,
    limitMicroUsd: 100,
    reservationMicroUsd: 10,
  });
  await createSummaryBudgetRepository(db).reserve({
    workspaceId,
    jobId: requestId,
    budgetId,
    model,
    reservationMicroUsd: 10,
  });
  return { workspaceId, requestId, model, inputTokenBound: 10, maxOutputTokens: 5 };
}

void describe("native Assistant inference writeback", () => {
  void it("exports an unknown claim idempotently without granting another admission", async () => {
    const input = await claim();
    await Promise.all(
      Array.from({ length: 5 }, () => repository.exportInference({ claim: input })),
    );
    const unknown = await receipt(input);
    assert.ok(unknown);
    assert.equal(unknown.inputTokens, null);
    assert.equal(unknown.outputTokens, null);
    assert.equal(unknown.settledAt, null);
    await repository.exportInference({ claim: input });
    assert.deepEqual(await receipt(input), unknown);
    await assert.rejects(repository.claimInference(input), conflict);
  });

  void it("atomically exports known totals and rejects changes to the claim or settlement", async () => {
    const input = await claim();
    const usage = { inputTokens: 30, outputTokens: 20 };
    await Promise.all(
      Array.from({ length: 5 }, () => repository.exportInference({ claim: input, usage })),
    );
    const settled = await receipt(input);
    assert.equal(settled?.inputTokens, 30);
    assert.equal(settled?.outputTokens, 20);
    assert.ok(settled?.settledAt);
    for (const changed of [
      { ...input, model: "changed/model" },
      { ...input, inputTokenBound: 11 },
      { ...input, maxOutputTokens: 6 },
    ]) {
      await assert.rejects(repository.exportInference({ claim: changed, usage }), conflict);
    }
    await assert.rejects(
      repository.exportInference({ claim: input, usage: { ...usage, inputTokens: 31 } }),
      conflict,
    );
    await assert.rejects(
      repository.exportInference({ claim: input, usage: { ...usage, outputTokens: 21 } }),
      conflict,
    );
    await repository.exportInference({ claim: input });
    assert.deepEqual(await receipt(input), settled, "unknown replay cannot erase known totals");
    await assert.rejects(repository.claimInference(input), conflict);
  });

  void it("settles a previously exported unknown claim, including authoritative zero totals", async () => {
    const input = await claim();
    await repository.exportInference({ claim: input });
    const unknown = await receipt(input);
    const usage = { inputTokens: 0, outputTokens: 0 };
    await repository.exportInference({ claim: input, usage });
    await repository.recordInference({ ...input, ...usage });
    const settled = await receipt(input);
    assert.equal(settled?.inputTokens, 0);
    assert.equal(settled?.outputTokens, 0);
    assert.ok(settled?.settledAt);
    assert.deepEqual(settled?.createdAt, unknown?.createdAt);
  });

  void it("records late totals after native claim export has already been acknowledged", async () => {
    const input = await claim();
    await repository.exportInference({ claim: input });
    const usage = { inputTokens: 17, outputTokens: 3 };
    await repository.recordInference({ ...input, ...usage });
    await repository.exportInference({ claim: input, usage });
    const settled = await receipt(input);
    assert.equal(settled?.inputTokens, usage.inputTokens);
    assert.equal(settled?.outputTokens, usage.outputTokens);
    assert.ok(settled?.settledAt);
  });

  void it("rejects invalid totals before creating any claim and rolls back with its owner", async () => {
    const input = await claim();
    for (const usage of [
      { inputTokens: Number.NaN, outputTokens: 1 },
      { inputTokens: 1, outputTokens: -1 },
      { inputTokens: 1.5, outputTokens: 1 },
      { inputTokens: 1, outputTokens: 2_147_483_648 },
    ]) {
      await assert.rejects(repository.exportInference({ claim: input, usage }), conflict);
    }
    assert.equal(await receipt(input), undefined);
    await assert.rejects(
      db.transaction(async (tx) => {
        await createUsageRepository(tx).exportInference({
          claim: input,
          usage: { inputTokens: 1, outputTokens: 1 },
        });
        throw new Error("Synthetic owner rollback");
      }),
      /Synthetic owner rollback/,
    );
    assert.equal(await receipt(input), undefined);
  });

  void it("rejects historical inference collisions without settling or duplicating them", async () => {
    const input = await oldInference();
    await createInferenceRepository(db).reserve(input);
    await assert.rejects(repository.exportInference({ claim: input }), conflict);
    await assert.rejects(
      repository.exportInference({
        claim: input,
        usage: { inputTokens: 3, outputTokens: 2 },
      }),
      conflict,
    );
    assert.equal(await receipt(input), undefined);
    const [old] = await db
      .select()
      .from(inferenceReceipts)
      .where(eq(inferenceReceipts.requestId, input.requestId));
    assert.equal(old?.settledAt, null);
  });

  void it("serializes native writeback against historical inference admission", async () => {
    const input = await oldInference();
    const attempts = await Promise.allSettled([
      repository.exportInference({ claim: input }),
      createInferenceRepository(db).reserve(input),
    ]);
    assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = attempts.find((result) => result.status === "rejected");
    assert.ok(rejected?.status === "rejected" && conflict(rejected.reason));
  });

  void it("rejects historical summary collisions and preserves unknown historical totals", async () => {
    const input = await oldSummary();
    await assert.rejects(repository.exportInference({ claim: input }), conflict);
    await assert.rejects(
      repository.exportInference({
        claim: input,
        usage: { inputTokens: 3, outputTokens: 2 },
      }),
      conflict,
    );
    assert.equal(await receipt(input), undefined);
    const [old] = await db
      .select()
      .from(summaryInferenceReservations)
      .where(eq(summaryInferenceReservations.jobId, input.requestId));
    assert.equal(old?.inputTokens, null);
    assert.equal(old?.outputTokens, null);
    assert.equal(old?.settledAt, null);
  });
});
