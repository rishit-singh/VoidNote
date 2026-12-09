import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, it } from "node:test";

import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";

import {
  ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT,
  ASSISTANT_TOOL_SOURCE_LIMIT,
  type AssistantSource,
  type AssistantSourceClosure,
  assistantSourceIdentity,
} from "../../src/contracts/assistant";
import { assistantPublicationReceiptSchema } from "../../src/contracts/assistant/publication";
import { WorkspaceError } from "../../src/contracts/workspace";
import { createAssistantRepository } from "../../src/db/assistant";
import { assistantArtifacts, assistantMemories } from "../../src/db/assistant-schema";
import * as schema from "../../src/db/schema";
import { db, note, repository, setupDatabase, sql, teardownDatabase, workspace } from "./fixture";

before(setupDatabase);
after(teardownDatabase);

const assistant = createAssistantRepository(db);

function dependencyUnion(closures: AssistantSourceClosure[]): AssistantSource[] {
  return [
    ...new Map(
      closures
        .flatMap((closure) => closure.dependencies)
        .map((source) => [assistantSourceIdentity(source), source]),
    ).values(),
  ];
}

async function fixture(size = 30) {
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
    durationSeconds: size * 3,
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
  const sources: AssistantSource[] = Array.from({ length: size }, (_, index) => ({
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

void it("publishes 109 utterances in bounded tool pages with constant SQL growth and historical replay", async (t) => {
  const f = await fixture(109);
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
  const counts: number[] = [];
  for (const size of [1, 30, 109]) {
    const sources = f.sources.slice(0, size);
    const turn = await accept(f);
    const tools = [];
    for (let offset = 0; offset < size; offset += ASSISTANT_TOOL_SOURCE_LIMIT) {
      tools.push({
        id: `read-${offset}`,
        name: "transcript_read",
        status: "succeeded" as const,
        summary: "Read evidence",
        sources: sources.slice(offset, offset + ASSISTANT_TOOL_SOURCE_LIMIT),
      });
    }
    const output = { text: "Grounded answer", sources, tools };
    statements = 0;
    const receipt = assistantPublicationReceiptSchema.parse(
      await publisher.completeTurn(f.workspaceId, turn.id, output),
    );
    counts.push(statements);
    assert.deepEqual(receipt.publication.message.sources, sources);
    assert.deepEqual(
      assistantPublicationReceiptSchema.parse(
        await publisher.completeTurn(f.workspaceId, turn.id, output),
      ),
      receipt,
    );
  }
  assert.equal(new Set(counts).size, 1);
  const history = await assistant.history(f.principal, f.workspaceId, f.thread.id);
  const context = await assistant.contextHistory(f.workspaceId, f.thread.id);
  for (const messages of [history.messages, context]) {
    assert.deepEqual(
      messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.sources.length),
      [1, 30, 109],
    );
  }
  t.diagnostic(`SQL counts for 1/30/109 utterances: ${JSON.stringify(counts)}`);
});

void it("rejects a stale non-displayed dependency beyond source 100", async () => {
  const f = await fixture(109);
  const turn = await accept(f);
  await assert.rejects(
    assistant.completeTurn(f.workspaceId, turn.id, {
      text: "Answer with one displayed citation",
      sources: f.sources.slice(0, 1),
      tools: [
        {
          id: "first-page",
          name: "transcript_read",
          status: "succeeded",
          summary: "Read evidence",
          sources: f.sources.slice(0, 100),
        },
        {
          id: "last-page",
          name: "transcript_read",
          status: "succeeded",
          summary: "Read evidence",
          sources: f.sources.slice(100).map((source, index) => ({
            ...source,
            revision: index === 8 ? 0 : source.revision,
          })),
        },
      ],
    }),
    (error: unknown) => error instanceof WorkspaceError && error.code === "conflict",
  );
});

void it("counts the recursive union once while keeping the shared total bound", async () => {
  const f = await fixture(ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT);
  const memory = await assistant.remember(f.principal, f.workspaceId, {
    operationId: randomUUID(),
    subjectId: null,
    kind: "claim",
    content: "Nested evidence",
    provenance: "source-supported",
    sources: f.sources.slice(0, 30),
    expiresAt: null,
  });
  const memorySource: AssistantSource = {
    kind: "memory",
    id: memory.id,
    revision: memory.revision,
    label: "Memory",
  };
  const turn = await accept(f);
  const sources = [...f.sources.slice(0, ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT - 1), memorySource];
  const receipt = assistantPublicationReceiptSchema.parse(
    await assistant.completeTurn(f.workspaceId, turn.id, {
      text: "All dependencies retained",
      sources,
      tools: [],
    }),
  );
  assert.deepEqual(receipt.publication.message.sources, sources);

  const overflowTurn = await accept(f);
  await assert.rejects(
    assistant.completeTurn(f.workspaceId, overflowTurn.id, {
      text: "One hidden dependency over capacity",
      sources: f.sources,
      tools: [
        {
          id: "nested",
          name: "memory_read",
          status: "succeeded",
          summary: "Read",
          sources: [memorySource],
        },
      ],
    }),
    (error: unknown) => error instanceof WorkspaceError && error.code === "conflict",
  );
});

async function artifact(f: Awaited<ReturnType<typeof fixture>>, sources: AssistantSource[]) {
  const saved = await assistant.createArtifact(f.principal, f.workspaceId, {
    operationId: randomUUID(),
    kind: "file",
    noteId: null,
    name: "Evidence",
    mediaType: "text/markdown",
    content: "Saved supported evidence",
    sources,
  });
  return { kind: "artifact", id: saved.id, revision: saved.revision, label: saved.name } as const;
}

void it("read closure exposes hidden artifact dependencies before capacity admission and preserves stale pins", async (t) => {
  const f = await fixture(260);
  const root = await artifact(f, f.sources.slice(230));
  const single = await artifact(f, f.sources.slice(230, 231));
  const statements: string[] = [];
  const reader = createAssistantRepository(
    drizzle(sql, {
      schema,
      logger: {
        logQuery(query) {
          statements.push(query);
        },
      },
    }),
  );
  await reader.readDependencies(f.principal, f.workspaceId, [single]);
  const singleCount = statements.length;
  statements.length = 0;
  const [rootClosure] = await reader.readDependencies(f.principal, f.workspaceId, [root]);
  const closure = rootClosure!.dependencies;
  assert.deepEqual(rootClosure!.source, root);
  assert.equal(statements.length, singleCount);
  assert.ok(statements.every((query) => !/\b(insert|update|delete)\b/i.test(query)));
  assert.ok(
    statements
      .filter((query) => /\bfor\s+(share|update)\b/i.test(query))
      .every(
        (query) =>
          query.includes("workspace_memberships") && !query.includes("assistant_artifacts"),
      ),
  );
  t.diagnostic(
    `Read closure SQL counts for 1/30 transcript descendants: ${singleCount}/${statements.length}`,
  );
  assert.deepEqual(closure, [root, ...f.sources.slice(230)]);
  assert.equal(
    new Set([...f.sources.slice(0, 230), ...closure].map(assistantSourceIdentity)).size,
    261,
  );
  await assert.rejects(
    assistant.readDependencies(f.principal, f.workspaceId, [...f.sources.slice(0, 230), root]),
    (error: unknown) => error instanceof WorkspaceError && error.code === "conflict",
  );

  const turn = await accept(f);
  const withinCapacity = [...f.sources.slice(0, 225), ...closure];
  assert.equal(withinCapacity.length, 256);
  assert.equal(
    (
      await assistant.completeTurn(f.workspaceId, turn.id, {
        text: "Bounded complete evidence",
        sources: withinCapacity,
        tools: [],
      })
    )?.status,
    "succeeded",
  );

  await db
    .update(schema.processingRuns)
    .set({ transcriptGeneration: 2 })
    .where(
      and(
        eq(schema.processingRuns.workspaceId, f.workspaceId),
        eq(schema.processingRuns.id, f.runId),
      ),
    );
  const stale = dependencyUnion(
    await assistant.readDependencies(f.principal, f.workspaceId, [root]),
  );
  assert.deepEqual(stale, closure, "discovery must never rebase historical descendant revisions");
  const staleTurn = await accept(f);
  await assert.rejects(
    assistant.completeTurn(f.workspaceId, staleTurn.id, {
      text: "Stale evidence",
      sources: stale,
      tools: [],
    }),
    (error: unknown) => error instanceof WorkspaceError && error.code === "conflict",
  );
});

void it("direct dependency reads reuse the original authorized array without SQL", async () => {
  const f = await fixture(109);
  let statements = 0;
  const reader = createAssistantRepository(
    drizzle(sql, {
      schema,
      logger: {
        logQuery() {
          statements += 1;
        },
      },
    }),
  );
  const closures = await reader.readDependencies(f.principal, f.workspaceId, f.sources);
  assert.equal(closures.length, f.sources.length);
  closures.forEach((closure, index) => {
    assert.equal(closure.source, f.sources[index]);
    assert.equal(closure.dependencies[0], f.sources[index]);
  });
  assert.equal(statements, 0);
});

void it("the 256-source closure counts identities once while validating memory in both contexts", async () => {
  const f = await fixture(254);
  const memory = await assistant.remember(f.principal, f.workspaceId, {
    operationId: randomUUID(),
    subjectId: null,
    kind: "claim",
    content: "Shared evidence",
    provenance: "source-supported",
    sources: f.sources.slice(0, 30),
    expiresAt: null,
  });
  const memorySource: AssistantSource = {
    kind: "memory",
    id: memory.id,
    revision: memory.revision,
    label: "Memory",
  };
  const root = await artifact(f, [memorySource]);
  const closure = dependencyUnion(
    await assistant.readDependencies(f.principal, f.workspaceId, [
      ...f.sources,
      memorySource,
      root,
    ]),
  );
  assert.equal(closure.length, ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT);
  const turn = await accept(f);
  assert.equal(
    (
      await assistant.completeTurn(f.workspaceId, turn.id, {
        text: "Shared source identity, distinct validation contexts",
        sources: closure,
        tools: [],
      })
    )?.status,
    "succeeded",
  );
});

void it("recursive reads enforce private roots, workspace membership, pinned revisions and cycle bounds", async () => {
  const f = await fixture();
  const root = await artifact(f, f.sources.slice(0, 1));
  const memory = await assistant.remember(f.principal, f.workspaceId, {
    operationId: randomUUID(),
    subjectId: null,
    kind: "claim",
    content: "Evidence",
    provenance: "source-supported",
    sources: [root],
    expiresAt: null,
  });
  const memorySource: AssistantSource = {
    kind: "memory",
    id: memory.id,
    label: "Memory",
    revision: memory.revision,
  };
  const turn = await accept(f);
  const receipt = assistantPublicationReceiptSchema.parse(
    await assistant.completeTurn(f.workspaceId, turn.id, {
      text: "Saved answer",
      sources: [],
      tools: [
        {
          id: "read",
          name: "artifact_get",
          status: "succeeded",
          summary: "Evidence",
          sources: [memorySource],
        },
      ],
    }),
  );
  const message: AssistantSource = {
    kind: "message",
    id: receipt.publication.message.id,
    label: "Message",
  };
  assert.deepEqual(
    dependencyUnion(await assistant.readDependencies(f.principal, f.workspaceId, [message])),
    [message, memorySource, root, f.sources[0]],
  );
  const owned = await assistant.readDependencies(f.principal, f.workspaceId, [
    message,
    memorySource,
    root,
  ]);
  assert.deepEqual(
    owned.map((closure) => closure.source),
    [message, memorySource, root],
  );
  assert.deepEqual(
    owned.map((closure) => closure.dependencies.length),
    [4, 3, 2],
  );
  assert.ok(owned.every((closure) => closure.dependencies.at(-1)?.id === f.sources[0]!.id));

  const other = await workspace();
  await assert.rejects(
    assistant.readDependencies(other.principal, f.workspaceId, [root]),
    (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
  );
  await db.insert(schema.workspaceMemberships).values({
    workspaceId: f.workspaceId,
    userId: other.principal.id,
    role: "member",
  });
  for (const source of [root, memorySource, message]) {
    await assert.rejects(
      assistant.readDependencies(other.principal, f.workspaceId, [source]),
      (error: unknown) => error instanceof WorkspaceError && error.code === "not_found",
    );
  }

  assert.deepEqual(
    dependencyUnion(
      await assistant.readDependencies(f.principal, f.workspaceId, [
        { ...root, revision: undefined },
      ]),
    ),
    [root, f.sources[0]],
  );
  await assert.rejects(
    assistant.readDependencies(f.principal, f.workspaceId, [{ ...root, revision: 0 }]),
    (error: unknown) => error instanceof WorkspaceError && error.code === "conflict",
  );
  await db
    .update(assistantMemories)
    .set({ revision: memory.revision + 1 })
    .where(
      and(eq(assistantMemories.workspaceId, f.workspaceId), eq(assistantMemories.id, memory.id)),
    );
  await assert.rejects(
    assistant.readDependencies(f.principal, f.workspaceId, [memorySource]),
    (error: unknown) => error instanceof WorkspaceError && error.code === "conflict",
  );

  await db
    .update(assistantArtifacts)
    .set({ sources: [root] })
    .where(
      and(eq(assistantArtifacts.workspaceId, f.workspaceId), eq(assistantArtifacts.id, root.id)),
    );
  await assert.rejects(
    assistant.readDependencies(f.principal, f.workspaceId, [root]),
    (error: unknown) =>
      error instanceof WorkspaceError && error.code === "conflict" && /cycle/.test(error.message),
  );
});

void it("artifact and memory writes reject overdeep parent graphs before committing their receipts", async () => {
  const f = await fixture(1);
  let root = f.sources[0]!;
  for (let depth = 0; depth < 8; depth += 1) {
    root = await artifact(f, [root]);
  }
  assert.equal(
    (await assistant.readDependencies(f.principal, f.workspaceId, [root]))[0]!.dependencies.length,
    9,
  );
  const overdepth = (error: unknown) =>
    error instanceof WorkspaceError && error.code === "conflict" && /depth/.test(error.message);

  const artifactInput = {
    operationId: randomUUID(),
    kind: "file" as const,
    noteId: null,
    name: "Overdeep",
    mediaType: "text/markdown" as const,
    content: "Evidence",
    sources: [root],
  };
  await assert.rejects(
    assistant.createArtifact(f.principal, f.workspaceId, artifactInput),
    overdepth,
  );
  const repaired = await assistant.createArtifact(f.principal, f.workspaceId, {
    ...artifactInput,
    sources: f.sources,
  });
  assert.ok(repaired.id, "failed depth admission must roll back the operation receipt");

  const memoryInput = {
    operationId: randomUUID(),
    subjectId: null,
    kind: "claim" as const,
    content: "Evidence",
    provenance: "source-supported" as const,
    sources: [root],
    expiresAt: null,
  };
  await assert.rejects(assistant.remember(f.principal, f.workspaceId, memoryInput), overdepth);
  const memory = await assistant.remember(f.principal, f.workspaceId, {
    ...memoryInput,
    sources: f.sources,
  });
  const revisionOperation = randomUUID();
  await assert.rejects(
    assistant.reviseMemory(
      f.principal,
      f.workspaceId,
      memory.id,
      memory.revision,
      "Changed",
      [root],
      "Correction",
      revisionOperation,
    ),
    overdepth,
  );
  const revised = await assistant.reviseMemory(
    f.principal,
    f.workspaceId,
    memory.id,
    memory.revision,
    "Changed",
    f.sources,
    "Correction",
    revisionOperation,
  );
  assert.equal(revised.revision, memory.revision + 1);

  await db
    .update(assistantArtifacts)
    .set({ sources: [root] })
    .where(
      and(
        eq(assistantArtifacts.workspaceId, f.workspaceId),
        eq(assistantArtifacts.id, repaired.id),
      ),
    );
  await assert.rejects(
    assistant.readDependencies(f.principal, f.workspaceId, [
      root,
      { kind: "artifact", id: repaired.id, revision: repaired.revision, label: repaired.name },
    ]),
    overdepth,
    "cached subtree heights must still reject a deeper second root",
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
