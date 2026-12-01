import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { and, eq } from "drizzle-orm";

import { pinResearchRunPolicy } from "../../src/config/research-runs";
import { createResearchRunsRepository } from "../../src/db/research/runs";
import { researchRuns } from "../../src/db/research-runs-schema";
import { db, setupDatabase, teardownDatabase, workspace } from "./fixture";

before(setupDatabase);
after(teardownDatabase);

void test("cancelled research retains rotating cleanup intent until exact acknowledgement, including replay", async () => {
  const owner = await workspace();
  const runs = createResearchRunsRepository(db);
  const policy = pinResearchRunPolicy(
    {
      version: "research-v1",
      promptVersion: "research-extract-v2",
      provider: "workers-ai",
      model: "isolated-cancellation-test",
    },
    "research-workflow-v3",
  );
  const accepted = await Promise.all(
    ["first", "second"].map((label) =>
      runs.request(
        owner.principal,
        {
          workspaceId: owner.workspaceId,
          commandId: randomUUID(),
          question: `Investigate the ${label} public program.`,
          subquestions: [],
          sourceUrls: ["https://example.org/evidence"],
          discoverSources: false,
        },
        policy,
      ),
    ),
  );
  const keys = accepted.map((run) => ({ workspaceId: owner.workspaceId, runId: run.id }));
  async function cancellationMarker(runId: string) {
    const [row] = await db
      .select({ marker: researchRuns.cancellationDispatchedAt })
      .from(researchRuns)
      .where(and(eq(researchRuns.workspaceId, owner.workspaceId), eq(researchRuns.id, runId)));
    assert.ok(row);
    return row.marker;
  }
  await runs.acknowledgeCancellation(keys[0]!);
  assert.equal(await cancellationMarker(keys[0]!.runId), null);

  // Simulate a recent ordinary dispatch; cancel must immediately make cleanup due.
  await runs.pendingDispatch(20);
  for (const run of accepted) {
    assert.equal(
      (await runs.cancel(owner.principal, owner.workspaceId, run.id)).status,
      "cancelled",
    );
  }
  const first = await runs.pendingDispatch(1);
  const second = await runs.pendingDispatch(1);
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.notEqual(first[0]!.runId, second[0]!.runId);
  assert.deepEqual(await runs.pendingDispatch(20), []);

  // The first termination failed, so its marker stays null and becomes due again.
  await runs.acknowledgeCancellation(second[0]!);
  await db
    .update(researchRuns)
    .set({ dispatchCheckedAt: new Date(Date.now() - 180_000) })
    .where(
      and(eq(researchRuns.workspaceId, owner.workspaceId), eq(researchRuns.id, first[0]!.runId)),
    );
  assert.deepEqual(await runs.pendingDispatch(20), first);
  assert.equal(await cancellationMarker(first[0]!.runId), null);
  await runs.acknowledgeCancellation(first[0]!);
  const acknowledged = await cancellationMarker(first[0]!.runId);
  assert.ok(acknowledged);
  await runs.cancel(owner.principal, owner.workspaceId, first[0]!.runId);
  await runs.acknowledgeCancellation(first[0]!);
  assert.equal((await cancellationMarker(first[0]!.runId))?.getTime(), acknowledged.getTime());
  assert.deepEqual(await runs.pendingDispatch(20), []);
  assert.equal(await runs.claim(first[0]!), false);
});
