import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, it } from "node:test";

import { and, eq, sql as query } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import type { ContextReference } from "../../src/ai/context";
import { summaryPolicy } from "../../src/ai/runtime";
import type { SummaryAnalysis } from "../../src/contracts/analysis";
import type { AssistantSource } from "../../src/contracts/assistant";
import { WorkspaceError } from "../../src/contracts/workspace";
import { createAnalysisRepository } from "../../src/db/analysis";
import { createAssistantRepository } from "../../src/db/assistant";
import { assistantMemories } from "../../src/db/assistant-schema";
import * as schema from "../../src/db/schema";
import {
  db,
  note,
  person,
  repository,
  setupDatabase,
  sql,
  teardownDatabase,
  workspace,
} from "./fixture";

before(setupDatabase);
after(teardownDatabase);

const assistant = createAssistantRepository(db);
const summary = createAnalysisRepository(db);
const policy = { version: 1, model: "test-only", maxSteps: 1 };

async function fixture() {
  const owner = await workspace();
  const saved = await repository.saveNote(owner.principal, owner.workspaceId, note());
  const profile = await repository.savePerson(owner.principal, owner.workspaceId, person());
  const recordingId = randomUUID();
  const runId = randomUUID();
  const passageId = randomUUID();

  await db.insert(schema.recordings).values({
    workspaceId: owner.workspaceId,
    id: recordingId,
    noteId: saved.id,
    actorId: owner.principal.id,
    sha256: "a".repeat(64),
    bytes: 20,
    mimeType: "audio/webm",
    durationSeconds: 20,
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
  await db.insert(schema.transcriptUtterances).values({
    workspaceId: owner.workspaceId,
    runId,
    id: passageId,
    sequence: 0,
    text: "Ship the release on Friday.",
    speakerLabel: "SPEAKER_00",
    startSeconds: 0,
    endSeconds: 5,
  });

  const job = await summary.request(
    owner.principal,
    owner.workspaceId,
    {
      commandId: randomUUID(),
      noteId: saved.id,
    },
    summaryPolicy("@cf/test/summary"),
  );
  const context = await summary.prepareContext(owner.workspaceId, job.id);
  const checksum = createHash("sha256").update(JSON.stringify(context)).digest("hex");
  const reference: ContextReference = {
    snapshotId: context.snapshotId,
    objectKey: `analysis/${context.snapshotId}/${checksum}.json`,
    checksum,
    source: context.source,
    noteRevision: context.noteRevision,
    profiles: context.people.map(({ personId, revision }) => ({ personId, revision })),
  };
  const analysis: SummaryAnalysis = {
    quickSummary: [
      {
        text: "The release is planned.",
        citations: [
          {
            evidenceId: context.passages[0]!.evidenceId,
            quote: context.passages[0]!.text,
          },
        ],
      },
    ],
    detailedSummary: [],
    keywords: [],
    decisions: [],
    nextSteps: [],
    keyMoments: [],
    participants: [],
    engagement: { observations: [], limitations: ["Audio was not reviewed."] },
    agendaAssessment: [],
    memoryCandidates: [],
    overlapFindings: [],
    uncertainties: [],
  };

  await summary.pinContext(owner.workspaceId, job.id, reference);
  await summary.publish(owner.workspaceId, job.id, reference, analysis);

  const summarySource: AssistantSource = {
    kind: "summary",
    id: job.id,
    noteId: saved.id,
    revision: 1,
    label: "Saved Summary",
  };
  const artifact = await assistant.createArtifact(owner.principal, owner.workspaceId, {
    operationId: randomUUID(),
    kind: "file",
    noteId: null,
    name: "Evidence",
    mediaType: "text/plain",
    content: "Source notes",
    sources: [summarySource],
  });
  const memory = await assistant.remember(owner.principal, owner.workspaceId, {
    operationId: randomUUID(),
    subjectId: null,
    kind: "claim",
    content: "Release notes",
    provenance: "source-supported",
    sources: [{ kind: "artifact", id: artifact.id, revision: 1, label: "Evidence" }],
    expiresAt: null,
  });

  return {
    ...owner,
    note: saved,
    profile,
    runId,
    recordingId,
    passageId,
    job,
    reference,
    analysis,
    memory,
    summarySource,
  };
}

async function running(f: Awaited<ReturnType<typeof fixture>>) {
  const thread = await assistant.openThread(f.principal, f.workspaceId, randomUUID(), null);
  const turn = await assistant.requestTurn(
    f.principal,
    f.workspaceId,
    thread.id,
    randomUUID(),
    "Question",
    policy,
  );

  await assistant.beginTurn(f.workspaceId, turn.id);

  return { thread, turn };
}

void it("Summary replay and nested Ask sources share run-before-job order in either source order", async () => {
  const f = await fixture();

  for (const reverse of [false, true]) {
    const { thread, turn } = await running(f);
    const client = postgres(process.env.TEST_DATABASE_URL!, { max: 1, prepare: false });
    const publisher = createAssistantRepository(drizzle(client, { schema }));
    const sources: AssistantSource[] = [
      { kind: "memory", id: f.memory.id, label: "Remembered evidence", revision: 1 },
      { kind: "person", id: f.profile.id, label: "Profile", revision: 1 },
      {
        kind: "transcript",
        id: f.passageId,
        noteId: f.note.id,
        runId: f.runId,
        recordingId: f.recordingId,
        label: "Transcript",
        revision: 1,
      },
    ];
    let publishing: Promise<PromiseSettledResult<unknown>[]> | undefined;

    try {
      await client`set statement_timeout = '10s'`;
      const [backend] = await client<{ pid: number }[]>`select pg_backend_pid() as pid`;

      await db.transaction(async (tx) => {
        await tx.execute(query`set local statement_timeout = '5s'`);
        const [holder] = await tx.execute<{ pid: number }>(query`select pg_backend_pid() as pid`);

        await tx
          .select({ id: schema.processingRuns.id })
          .from(schema.processingRuns)
          .where(
            and(
              eq(schema.processingRuns.workspaceId, f.workspaceId),
              eq(schema.processingRuns.id, f.runId),
            ),
          )
          .for("update");
        publishing = Promise.allSettled([
          publisher.completeTurn(f.workspaceId, turn.id, {
            text: "Grounded answer",
            tools: [],
            sources: reverse ? sources.reverse() : sources,
          }),
        ]);
        const deadline = Date.now() + 5_000;

        for (;;) {
          const [state] = await sql<{ blocked: boolean }[]>`
            select ${holder!.pid}::int = any(pg_blocking_pids(${backend!.pid}::int)) as blocked`;

          if (state?.blocked) {
            break;
          }
          assert.ok(Date.now() < deadline, "Ask did not reach the held Summary source run");
        }

        // Execute the real replay in a savepoint on the run-owning transaction.
        // Old Ask validation owns the job while waiting for our run: deadlock.
        await createAnalysisRepository(tx).publish(
          f.workspaceId,
          f.job.id,
          f.reference,
          f.analysis,
        );
      });

      const outcomes = await publishing!;

      assert.equal(outcomes[0]!.status, "fulfilled", JSON.stringify(outcomes));
      const history = await assistant.history(f.principal, f.workspaceId, thread.id);

      assert.equal(history.messages.filter((message) => message.role === "assistant").length, 1);
      assert.equal(history.latestTurn?.status, "succeeded");
    } finally {
      await publishing;
      await client.end({ timeout: 5 });
    }
  }
});

void it("nested Summary citations still reject changed source generations and deleted notes", async () => {
  const f = await fixture();
  const { thread, turn } = await running(f);
  const output = {
    text: "Must not publish",
    tools: [],
    sources: [{ kind: "memory" as const, id: f.memory.id, label: "Evidence", revision: 1 }],
  };

  await db
    .update(schema.processingRuns)
    .set({ transcriptGeneration: 2 })
    .where(eq(schema.processingRuns.id, f.runId));
  await assert.rejects(
    assistant.completeTurn(f.workspaceId, turn.id, output),
    (error: unknown) => error instanceof WorkspaceError && error.code === "conflict",
  );
  assert.equal((await assistant.history(f.principal, f.workspaceId, thread.id)).messages.length, 1);

  await db
    .update(schema.processingRuns)
    .set({ transcriptGeneration: 1 })
    .where(eq(schema.processingRuns.id, f.runId));
  await repository.deleteNote(f.principal, f.workspaceId, {
    commandId: randomUUID(),
    id: f.note.id,
    expectedRevision: f.note.revision,
  });
  await assert.rejects(
    assistant.completeTurn(f.workspaceId, turn.id, output),
    (error: unknown) => error instanceof WorkspaceError && error.code === "not_found",
  );
  assert.equal((await assistant.history(f.principal, f.workspaceId, thread.id)).messages.length, 1);
});

void it("a contended memory graph rolls back bounded SQL attempts and preserves exact publication retry", async () => {
  const f = await fixture();
  const { thread, turn } = await running(f);
  const output = {
    text: "Retained provider output",
    tools: [],
    sources: [{ kind: "memory" as const, id: f.memory.id, label: "Evidence", revision: 1 }],
  };

  await db.transaction(async (tx) => {
    await tx
      .select({ id: assistantMemories.id })
      .from(assistantMemories)
      .where(
        and(
          eq(assistantMemories.workspaceId, f.workspaceId),
          eq(assistantMemories.id, f.memory.id),
        ),
      )
      .for("update");
    await assert.rejects(
      assistant.completeTurn(f.workspaceId, turn.id, output),
      (error: unknown) => error instanceof Error && error.name === "SourceClosureChanged",
    );

    const history = await assistant.history(f.principal, f.workspaceId, thread.id);

    assert.equal(history.messages.length, 1);
    assert.equal(history.activeTurn?.status, "running");
  });

  await assistant.completeTurn(f.workspaceId, turn.id, output);
  await assistant.completeTurn(f.workspaceId, turn.id, output);
  const history = await assistant.history(f.principal, f.workspaceId, thread.id);

  assert.equal(history.messages.length, 2);
  assert.equal(history.messages.at(-1)?.text, output.text);
});
