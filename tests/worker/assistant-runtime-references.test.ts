import assert from "node:assert/strict";
import { test } from "node:test";

import {
  canReserveArtifactSave,
  resolveSourceReferences,
  resolveTranscriptCursor,
  clearTurnReferences,
  storeSourceReferences,
  storeTranscriptCursor,
} from "../../src/ai/assistant/runtime-references.ts";
import type { AssistantSource } from "../../src/contracts/assistant/index.ts";
import {
  assistantToolSchemaForVersion,
  assistantToolsForVersion,
} from "../../src/ai/assistant/tools.ts";

function storage() {
  const values = new Map<string, unknown>();
  return {
    get: <T>(key: string) => Promise.resolve(values.get(key) as T | undefined),
    put: (key: string, value: unknown) => {
      values.set(key, value);
      return Promise.resolve();
    },
    list: ({ prefix, limit }: { prefix: string; limit: number }) =>
      Promise.resolve(
        new Map([...values.entries()].filter(([key]) => key.startsWith(prefix)).slice(0, limit)),
      ),
    delete: (keys: string | string[]) => {
      const selected = Array.isArray(keys) ? keys : [keys];
      selected.forEach((key) => values.delete(key));
      return Promise.resolve(selected.length);
    },
  } as unknown as DurableObjectStorage;
}

const scope = {
  workspaceId: "10000000-0000-4000-8000-000000000001",
  threadId: "10000000-0000-4000-8000-000000000002",
  turnId: "10000000-0000-4000-8000-000000000003",
};
const source: AssistantSource = {
  kind: "transcript",
  id: "10000000-0000-4000-8000-000000000004",
  label: "Speaker · 12s",
  revision: 3,
};

void test("near-budget v7 requests reserve one artifact save only when step and tool budgets leave room", () => {
  const nearLimit = {
    version: "assistant-skills-v7",
    contextLimited: true,
    requestBytes: 80_000,
    maxContextBytes: 96_000,
    step: 5,
    maxSteps: 8,
    toolCalls: 5,
    maxToolCalls: 10,
    availableTools: ["transcript_read", "artifact_create"],
  };
  assert.equal(canReserveArtifactSave(nearLimit), true);
  assert.equal(canReserveArtifactSave({ ...nearLimit, step: 7 }), false);
  assert.equal(canReserveArtifactSave({ ...nearLimit, toolCalls: 10 }), false);
  assert.equal(canReserveArtifactSave({ ...nearLimit, requestBytes: 96_001 }), false);
  assert.equal(canReserveArtifactSave({ ...nearLimit, contextLimited: false }), false);
  assert.equal(canReserveArtifactSave({ ...nearLimit, version: "assistant-skills-v6" }), false);
});

void test("v7 uses sourceRefs and short cursors without changing historical schemas", () => {
  const v7 = assistantToolsForVersion("assistant-skills-v7").schemas;
  const v6Artifact = assistantToolSchemaForVersion("assistant-skills-v6", "artifact_create");
  const v7Artifact = assistantToolSchemaForVersion("assistant-skills-v7", "artifact_create");
  const v6Transcript = assistantToolSchemaForVersion("assistant-skills-v6", "transcript_read");
  const v7Transcript = assistantToolSchemaForVersion("assistant-skills-v7", "transcript_read");

  const saveBase = {
    kind: "note",
    noteId: null,
    name: "Questions",
    mediaType: "text/plain",
    content: "Draft",
  };
  assert.equal(v6Artifact.safeParse({ ...saveBase, sources: [] }).success, true);
  assert.equal(v6Artifact.safeParse({ ...saveBase, sourceRefs: ["handle"] }).success, false);
  assert.equal(v7Artifact.safeParse({ ...saveBase, sourceRefs: ["handle"] }).success, true);
  assert.equal(v7Artifact.safeParse({ ...saveBase, sources: [] }).success, false);
  const longCursorInput = {
    noteId: "10000000-0000-4000-8000-000000000005",
    cursor: "x".repeat(100),
  };
  assert.equal(v6Transcript.safeParse(longCursorInput).success, true);
  assert.equal(v7Transcript.safeParse(longCursorInput).success, false);
  assert.ok(v7.artifact_create);
});

void test("v7 source handles resolve only for their persisted turn scope", async () => {
  const db = storage();
  const [ref] = await storeSourceReferences(db, scope, [source]);
  assert.ok(ref);
  assert.equal(ref.length, 32);
  assert.deepEqual(await resolveSourceReferences(db, scope, [ref]), [source]);
  await assert.rejects(
    resolveSourceReferences(db, { ...scope, threadId: "other" }, [ref]),
    (error: { code?: string }) => error.code === "invalid_cursor",
  );
  await assert.rejects(
    resolveSourceReferences(db, scope, ["unknown"]),
    (error: { code?: string }) => error.code === "invalid_cursor",
  );
});

void test("v7 transcript cursors retain their exact database cursor and filters", async () => {
  const db = storage();
  const filter = '{"noteId":"note"}';
  const cursor = await storeTranscriptCursor(db, scope, filter, "long-exact-cursor");
  assert.equal(cursor.length, 32);
  assert.equal(await resolveTranscriptCursor(db, scope, cursor, filter), "long-exact-cursor");
  await assert.rejects(
    resolveTranscriptCursor(db, scope, cursor, '{"noteId":"other"}'),
    (error: { code?: string }) => error.code === "invalid_cursor",
  );
  await assert.rejects(
    resolveTranscriptCursor(db, { ...scope, turnId: "other" }, cursor, filter),
    (error: { code?: string }) => error.code === "invalid_cursor",
  );
});

void test("terminal cleanup removes only that turn's persisted references", async () => {
  const db = storage();
  const otherScope = { ...scope, turnId: "10000000-0000-4000-8000-000000000009" };
  const [ref, otherRef] = await Promise.all([
    storeSourceReferences(db, scope, [source]).then(([value]) => value!),
    storeSourceReferences(db, otherScope, [source]).then(([value]) => value!),
  ]);

  await clearTurnReferences(db, scope.turnId);

  await assert.rejects(resolveSourceReferences(db, scope, [ref]));
  assert.deepEqual(await resolveSourceReferences(db, otherScope, [otherRef]), [source]);
});
