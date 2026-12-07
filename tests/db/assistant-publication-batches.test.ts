import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, it } from "node:test";

import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";

import type { AssistantSource } from "../../src/contracts/assistant";
import { assistantPublicationReceiptSchema } from "../../src/contracts/assistant/publication";
import { WorkspaceError } from "../../src/contracts/workspace";
import { createAssistantRepository } from "../../src/db/assistant";
import * as schema from "../../src/db/schema";
import { db, note, repository, setupDatabase, sql, teardownDatabase, workspace } from "./fixture";

before(setupDatabase);
after(teardownDatabase);

const assistant = createAssistantRepository(db);

async function fixture() {
  const owner = await workspace();
  const saved = await repository.saveNote(owner.principal, owner.workspaceId, note());
  const recordingId = randomUUID();
  const runId = randomUUID();
  await db.insert(schema.recordings).values({
    workspaceId: owner.workspaceId,
    id: recordingId,
    noteId: saved.id,
    actorId: owner.principal.id,
    sha256: "a".repeat(64),
    bytes: 20,
    mimeType: "audio/webm",
    durationSeconds: 100,
    objectKey: `${owner.workspaceId}/recording`,
    status: "ready",
  });
  await db.insert(schema.processingRuns).values({
    workspaceId: owner.workspaceId,
    id: runId,
    noteId: saved.id,
    recordingId,
    actorId: owner.principal.id,
    config: { model: "test", transcriptionModel: "test" },
    status: "succeeded",
    transcriptGeneration: 1,
  });
  const sources: AssistantSource[] = Array.from({ length: 30 }, (_, index) => ({
    kind: "transcript",
    id: randomUUID(),
    noteId: saved.id,
    recordingId,
    runId,
    revision: 1,
    label: `Passage ${index}`,
    startSeconds: index * 3,
    endSeconds: index * 3 + 2,
  }));
  await db.insert(schema.transcriptUtterances).values(
    sources.map((source, index) => ({
      workspaceId: owner.workspaceId,
      runId,
      id: source.id,
      sequence: index,
      text: `Evidence ${index}`,
      speakerLabel: "SPEAKER_00",
      startSeconds: source.startSeconds!,
      endSeconds: source.endSeconds!,
    })),
  );
  const thread = await assistant.openThread(owner.principal, owner.workspaceId, randomUUID(), null);
  return { ...owner, note: saved, thread, runId, sources };
}

async function accept(f: Awaited<ReturnType<typeof fixture>>) {
  const turn = await assistant.requestTurn(
    f.principal,
    f.workspaceId,
    f.thread.id,
    randomUUID(),
    "Question",
    {},
  );
  await assistant.beginTurn(f.workspaceId, turn.id);
  return turn;
}

void it("batches one and thirty direct/nested transcript citations with unchanged labels and constant query counts", async (t) => {
  const f = await fixture();
  let statements = 0;
  const publisher = createAssistantRepository(
    drizzle(sql, {
      schema,
      logger: {
        logQuery() {
          statements += 1;
        },
      },
    }),
  );
  const counts = new Map<string, number[]>();
  for (const nested of [false, true]) {
    for (const size of [1, 30]) {
      const citations = f.sources.slice(0, size);
      const memory = nested
        ? await assistant.remember(f.principal, f.workspaceId, {
            operationId: randomUUID(),
            subjectId: null,
            kind: "claim",
            content: "Nested evidence",
            provenance: "source-supported",
            sources: citations,
            expiresAt: null,
          })
        : null;
      const sources: AssistantSource[] = memory
        ? [{ kind: "memory", id: memory.id, revision: memory.revision, label: "Nested evidence" }]
        : citations;
      const turn = await accept(f);
      statements = 0;
      const receipt = assistantPublicationReceiptSchema.parse(
        await publisher.completeTurn(f.workspaceId, turn.id, {
          text: "Grounded reply",
          sources,
          tools: [
            {
              id: "read",
              name: "context_read",
              status: "succeeded",
              summary: "Read",
              sources: citations.map((source) => ({ ...source, label: `Tool ${source.label}` })),
            },
          ],
        }),
      );
      const group = nested ? "nested" : "direct";
      counts.set(group, [...(counts.get(group) ?? []), statements]);
      assert.deepEqual(receipt.publication.message.sources, sources);
      assert.equal(receipt.publication.message.tools[0]!.sources.length, size);
      assert.equal(receipt.publication.message.tools[0]!.sources[0]!.label, "Tool Passage 0");
    }
  }
  assert.equal(new Set(counts.get("direct")).size, 1);
  assert.equal(new Set(counts.get("nested")).size, 1);
  assert.ok(counts.get("direct")![0]! < 30);
  assert.ok(counts.get("nested")![0]! < 40);
  t.diagnostic(
    `SQL statement counts for 1/30 citations: ${JSON.stringify(Object.fromEntries(counts))}`,
  );
});

void it("batched snapshots retain run scope, stale revision, anchor and materialized-passage checks", async () => {
  const f = await fixture();
  const turn = await accept(f);
  const source = f.sources[0]!;
  const publish = (citation: AssistantSource) =>
    assistant.completeTurn(f.workspaceId, turn.id, {
      text: "Answer",
      tools: [],
      sources: [citation],
    });
  await assert.rejects(
    publish({ ...source, revision: 2 }),
    (error: unknown) => error instanceof WorkspaceError && error.code === "conflict",
  );
  await assert.rejects(
    publish({ ...source, endSeconds: 100 }),
    (error: unknown) => error instanceof WorkspaceError && error.code === "conflict",
  );
  await assert.rejects(
    publish({ ...source, recordingId: randomUUID() }),
    (error: unknown) => error instanceof WorkspaceError && error.code === "not_found",
  );
  await db
    .update(schema.processingRuns)
    .set({ correctionsMaterializedAt: new Date() })
    .where(
      and(
        eq(schema.processingRuns.workspaceId, f.workspaceId),
        eq(schema.processingRuns.id, f.runId),
      ),
    );
  await assert.rejects(
    publish(source),
    (error: unknown) => error instanceof WorkspaceError && error.code === "not_found",
  );
  await db.insert(schema.transcriptSegments).values({
    workspaceId: f.workspaceId,
    runId: f.runId,
    id: source.id,
    sourceUtteranceId: source.id,
    sequence: 0,
    startSeconds: 0,
    endSeconds: 2,
    text: "Corrected evidence",
  });
  assert.equal((await publish(source))?.status, "succeeded");
});
