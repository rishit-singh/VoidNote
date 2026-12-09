import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import {
  assistantPublicationCapacity,
  finalAssistantAnswerText,
  prepareAssistantPublication,
} from "../../src/ai/assistant/publication";
import {
  ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT,
  ASSISTANT_TOOL_SOURCE_LIMIT,
  assistantHistorySchema,
  assistantMessageSchema,
  type AssistantSource,
  assistantSourceIdentity,
  type AssistantToolResult,
  assistantToolResultSchema,
} from "../../src/contracts/assistant";
import { assistantPublicationReceiptSchema } from "../../src/contracts/assistant/publication";

function transcriptSources(count: number): AssistantSource[] {
  const noteId = randomUUID();
  const recordingId = randomUUID();
  const runId = randomUUID();
  return Array.from({ length: count }, (_, index) => ({
    kind: "transcript",
    id: randomUUID(),
    label: `Utterance ${index}`,
    revision: 3,
    noteId,
    recordingId,
    runId,
    startSeconds: index,
    endSeconds: index + 1,
  }));
}

function pages(sources: AssistantSource[]): AssistantToolResult[] {
  const tools: AssistantToolResult[] = [];
  for (let offset = 0; offset < sources.length; offset += ASSISTANT_TOOL_SOURCE_LIMIT) {
    tools.push({
      id: `read-${offset}`,
      name: "transcript_read",
      status: "succeeded",
      summary: "Read evidence",
      sources: sources.slice(offset, offset + ASSISTANT_TOOL_SOURCE_LIMIT),
    });
  }
  return tools;
}

void test("109 utterances retain every dependency through publication, receipt and history readers", () => {
  const sources = transcriptSources(109);
  const tools = pages(sources);
  tools.forEach((tool) => assistantToolResultSchema.parse(tool));
  const publication = prepareAssistantPublication("Grounded answer", { tools });
  assert.equal(publication.kind, "complete");
  if (publication.kind !== "complete") return;
  assert.deepEqual(publication.completion.sources, sources);

  const threadId = randomUUID();
  const turnId = randomUUID();
  const createdAt = new Date(0).toISOString();
  const message = assistantMessageSchema.parse({
    ...publication.completion,
    id: randomUUID(),
    threadId,
    turnId,
    role: "assistant",
    createdAt,
  });
  const userMessage = {
    ...message,
    id: randomUUID(),
    role: "user",
    text: "Question",
    sources: [],
    tools: [],
  };
  const receipt = assistantPublicationReceiptSchema.parse({
    id: turnId,
    threadId,
    status: "succeeded",
    error: null,
    createdAt,
    updatedAt: createdAt,
    publication: {
      workspaceId: randomUUID(),
      actorId: randomUUID(),
      userMessage,
      message,
      acceptanceSequence: 1,
      sequence: 2,
      predecessorSequence: 0,
      predecessorMessageId: null,
    },
  });
  assert.deepEqual(receipt.publication.message.sources, sources);
  for (const historicalCount of [0, 30, 100, 109]) {
    const history = assistantHistorySchema.parse({
      thread: { id: threadId, noteId: null, title: "History", createdAt, updatedAt: createdAt },
      messages: [userMessage, { ...message, sources: sources.slice(0, historicalCount) }],
      activeTurn: null,
      nextCursor: null,
    });
    assert.equal(history.messages[1]!.sources.length, historicalCount);
  }
});

void test("publication accepts the shared dependency bound and rejects overflow without truncation", () => {
  const sources = transcriptSources(ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT + 1);
  const accepted = prepareAssistantPublication("Answer", {
    tools: pages(sources.slice(0, ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT)),
  });
  assert.equal(accepted.kind, "complete");
  const rejected = prepareAssistantPublication("Answer", { tools: pages(sources) });
  assert.equal(rejected.kind, "failure");
  if (rejected.kind !== "failure") return;
  assert.equal(rejected.preferWriteFailure, false);
  assert.match(rejected.error, /source dependency limit/);
  assert.equal(assistantMessageSchema.shape.sources.safeParse(sources).success, false);
  assert.equal(assistantToolResultSchema.safeParse(pages(sources)[0]).success, true);
  assert.equal(
    assistantToolResultSchema.safeParse({ ...pages(sources)[0], sources: sources.slice(0, 101) })
      .success,
    false,
  );
});

void test("admission counts retained identities and write reservations before new evidence is exposed", () => {
  const sources = transcriptSources(109);
  assert.deepEqual(assistantPublicationCapacity(sources, ASSISTANT_TOOL_SOURCE_LIMIT), {
    fits: true,
    measured: 209,
    limit: ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT,
    remaining: 47,
  });
  assert.equal(
    assistantPublicationCapacity([...sources, ...sources], ASSISTANT_TOOL_SOURCE_LIMIT).measured,
    209,
  );
  const nextPage = transcriptSources(48);
  assert.equal(
    assistantPublicationCapacity([...sources, ...nextPage], ASSISTANT_TOOL_SOURCE_LIMIT).fits,
    false,
  );
  assert.equal(assistantPublicationCapacity([...sources, ...nextPage]).fits, true);
  const changedRevision = { ...sources[0]!, revision: 4 };
  assert.equal(assistantPublicationCapacity([...sources, changedRevision]).measured, 110);
  // The caller's acknowledged invalidation removes the old identity, not the new one.
  assert.equal(
    assistantPublicationCapacity([
      ...sources.filter((source) => source.id !== changedRevision.id),
      changedRevision,
    ]).measured,
    109,
  );
  assert.throws(() => assistantPublicationCapacity(sources, -1), RangeError);
});

void test("deduplication ignores only presentation and retains stale revisions, scopes, anchors and digests", () => {
  const source = transcriptSources(1)[0]!;
  const person: AssistantSource = {
    kind: "person",
    id: randomUUID(),
    label: "Profile",
    revision: 2,
    contactRevision: 1,
  };
  const research: AssistantSource = {
    kind: "research-finding",
    id: randomUUID(),
    label: "Finding",
    researchRunId: randomUUID(),
    researchReportVersion: "research-report-v1",
    researchReportDigest: "a".repeat(64),
    researchFindingDigest: "b".repeat(64),
  };
  const distinct: AssistantSource[] = [
    source,
    { ...source, revision: 2 },
    { ...source, runId: randomUUID() },
    { ...source, startSeconds: 0.5 },
    person,
    { ...person, contactRevision: 2 },
    research,
    { ...research, researchReportDigest: "c".repeat(64) },
    { ...research, researchFindingDigest: "d".repeat(64) },
  ];
  const publication = prepareAssistantPublication("Only one displayed citation", {
    tools: pages([...distinct, { ...source, label: "Another label" }]),
  });
  assert.equal(publication.kind, "complete");
  if (publication.kind !== "complete") return;
  assert.equal(publication.completion.sources.length, distinct.length);
  assert.deepEqual(
    new Set(publication.completion.sources.map(assistantSourceIdentity)),
    new Set(distinct.map(assistantSourceIdentity)),
  );
  assert.equal(
    assistantSourceIdentity(source),
    assistantSourceIdentity({ ...source, url: undefined, label: "Changed presentation" }),
  );
});

void test("final answer validity is structural, not an English phrase filter", () => {
  const tools = pages(transcriptSources(1)).map((tool) => ({ ...tool, name: "notes_get" }));
  assert.equal(
    prepareAssistantPublication("I'll look after the agreed follow-up.", { tools }).kind,
    "complete",
  );
  assert.equal(
    prepareAssistantPublication("I'll look after the agreed follow-up.", { tools }, "historical")
      .kind,
    "failure",
  );
  for (const text of ["", " \n ", "x".repeat(100_001)]) {
    assert.equal(prepareAssistantPublication(text, { tools }).kind, "failure");
  }
});

void test("selects the final answer step from recovered native parts without earlier promises", () => {
  const parts = [
    { type: "step-start" },
    { type: "text", text: "I'll look into it." },
    { type: "tool-notes_get" },
    { type: "step-start" },
    { type: "reasoning", text: "Internal reasoning" },
    { type: "text", text: "I'll look after the agreed follow-up." },
    { type: "text", text: "The recorded deadline is Friday." },
  ];
  assert.equal(
    finalAssistantAnswerText(JSON.parse(JSON.stringify(parts)) as typeof parts),
    "I'll look after the agreed follow-up.\nThe recorded deadline is Friday.",
  );
  assert.equal(
    finalAssistantAnswerText([{ type: "text", text: "Plain recovered answer" }]),
    "Plain recovered answer",
  );
});

void test("tool-only or unfinished final steps cannot publish intermediate promises as answers", () => {
  for (const toolType of ["tool-notes_get", "dynamic-tool"]) {
    const parts = [
      { type: "step-start" },
      { type: "text", text: "I will check." },
      { type: toolType },
    ];
    assert.equal(finalAssistantAnswerText(parts), "");
    assert.equal(finalAssistantAnswerText(parts.slice(1)), "");
    assert.equal(
      finalAssistantAnswerText([...parts, { type: "text", text: "Still a tool step." }]),
      "",
    );
    assert.equal(finalAssistantAnswerText([...parts, { type: "step-start" }]), "");
  }
  assert.equal(finalAssistantAnswerText([{ type: "reasoning", text: "Thinking" }]), "");
  assert.equal(finalAssistantAnswerText([]), "");
});
