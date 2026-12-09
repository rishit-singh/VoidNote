import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { and, eq } from "drizzle-orm";

import { researchPolicySchema } from "../../src/config/research";
import { pinResearchRunPolicy } from "../../src/config/research-runs";
import { summaryPolicy } from "../../src/ai/runtime";
import type { SummaryResearchTargets } from "../../src/contracts/analysis/research-targets";
import { createAnalysisRepository } from "../../src/db/analysis";
import { createTranscriptCorrectionRepository } from "../../src/db/transcript-correction-repository";
import { admitSummaryResearch } from "../../src/db/research/summary-admission";
import { summaryResearchTargets } from "../../src/db/summary-research-schema";
import { WorkspaceError } from "../../src/contracts/workspace";
import {
  ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT,
  type AssistantSource,
  ObsoleteResearchMemorySourceError,
} from "../../src/contracts/assistant";
import { createAssistantRepository } from "../../src/db/assistant";
import {
  fingerprint,
  deterministicId,
  sourceValidationBudget,
  validateSources,
} from "../../src/db/assistant/shared";
import { applicationEvents, eventDeliveries } from "../../src/db/activity-schema";
import { consumeEventDelivery } from "../../src/events/runtime";
import { createKnowledgeOperations } from "../../src/db/assistant/knowledge";
import { createResearchMemoryOperations } from "../../src/db/assistant/research-memory";
import { publishedFindingSource } from "../../src/db/assistant/research-sources";
import { assistantMemoryRevisions } from "../../src/db/assistant-schema";
import { contactDetails } from "../../src/db/contact-schema";
import { createResearchRunsRepository } from "../../src/db/research/runs";
import { createContactResearchHistoryRepository } from "../../src/db/research/contact-history";
import {
  researchRunFindings,
  researchRuns,
  researchRunSources,
} from "../../src/db/research-runs-schema";
import {
  people,
  workspaceMemberships,
  recordings,
  processingRuns,
  transcriptUtterances,
  noteSummaries,
} from "../../src/db/schema";
import {
  db,
  note,
  person,
  repository,
  setupDatabase,
  teardownDatabase,
  workspace,
} from "./fixture";

before(setupDatabase);
after(teardownDatabase);

const memory = createResearchMemoryOperations(db);
const knowledge = createKnowledgeOperations(db);
const runs = createResearchRunsRepository(db);
const policy = pinResearchRunPolicy(
  researchPolicySchema.parse({
    version: "research-v1",
    promptVersion: "research-extract-v2",
    provider: "workers-ai",
    sourceProvider: "firecrawl",
    model: "isolated-memory-test-model",
    budgetId: randomUUID(),
    rateVersionId: randomUUID(),
  }),
  "research-workflow-v3",
);

async function publication(
  classification: "direct-evidence" | "deduction" = "direct-evidence",
  maxAgeDays?: number,
) {
  const owner = await workspace();
  const subject = await repository.savePerson(owner.principal, owner.workspaceId, person());
  const run = await runs.request(
    owner.principal,
    {
      workspaceId: owner.workspaceId,
      commandId: randomUUID(),
      question: "Which organization does this person work for?",
      subquestions: [],
      sourceUrls: ["https://example.org/person"],
      discoverSources: false,
      personId: subject.id,
      expectedProfileRevision: subject.revision,
      expectedContactRevision: 0,
      ...(maxAgeDays === undefined
        ? {}
        : {
            factRequests: [
              {
                key: "current_role",
                question: "Which organization does this person work for?",
                maxAgeDays,
              },
            ],
          }),
    },
    policy,
  );
  return completePublication(owner, subject, run.id, classification);
}

async function completePublication(
  owner: Awaited<ReturnType<typeof workspace>>,
  subject: Awaited<ReturnType<typeof repository.savePerson>>,
  runId: string,
  classification: "direct-evidence" | "deduction" = "direct-evidence",
  text = "Ada works for Example Organization.",
) {
  const key = { workspaceId: owner.workspaceId, runId };
  assert.equal(await runs.claim(key), true);
  const work = await runs.loadWork(key);
  assert.ok(work?.questions[0]);
  const sourceId = randomUUID();
  const retrievedAt = "2026-11-29T00:00:00.000Z";
  await runs.saveSource(key, {
    id: sourceId,
    requestedUrl: "https://example.org/person",
    url: "https://example.org/person",
    text,
    retrievedAt,
    digest: "a".repeat(64),
  });
  const findings = work.questions.map((question) => ({
    id: randomUUID(),
    questionId: question.id,
    question: question.question,
    outcome: "supported" as const,
    statement: text,
    classification,
    explanation: "An exact published passage.",
    citations: [
      {
        sourceId,
        url: "https://example.org/person",
        excerpt: text,
        startOffset: 0,
        endOffset: text.length,
        retrievedAt,
      },
    ],
  }));
  for (const finding of findings) {
    assert.equal(await runs.saveQuestionFinding(key, finding.questionId, finding), true);
  }
  const report = {
    version: "research-report-v1" as const,
    answer: text,
    quality: "answered" as const,
    findings,
    gaps: [],
  };
  assert.equal(await runs.finish(key, { status: "completed", report }), true);
  return { ...owner, subject, key, finding: findings[0]!, sourceId, report };
}

void test("256 source identities retain a nested research finding without spending its internal validation units twice", async () => {
  const f = await publication();
  const assistant = createAssistantRepository(db);
  const finding = await db.transaction((tx) =>
    publishedFindingSource(tx, f.workspaceId, f.key.runId, fingerprint(f.report), f.finding),
  );
  const saved = await knowledge.remember(f.principal, f.workspaceId, {
    operationId: randomUUID(),
    subjectId: null,
    kind: "claim",
    content: "Research evidence",
    provenance: "source-supported",
    sources: [finding],
    expiresAt: null,
  });
  const root: AssistantSource = {
    kind: "memory",
    id: saved.id,
    revision: saved.revision,
    label: "Memory",
  };
  const leaves: AssistantSource[] = Array.from({ length: 254 }, (_, index) => ({
    kind: "url",
    id: `https://example.org/evidence/${index}`,
    label: `Evidence ${index}`,
  }));
  const roots = [...leaves, root];
  const closure = await assistant.readDependencies(f.principal, f.workspaceId, roots);
  assert.equal(closure.flatMap((entry) => entry.dependencies).length, 256);
  assert.equal(closure.at(-1)!.validationDependencies?.length, 3);
  const budget = sourceValidationBudget(true);
  await db.transaction((tx) => validateSources(tx, f.principal, f.workspaceId, roots, budget));
  assert.equal(budget.remaining, 0);
  assert.equal(budget.researchRemaining, ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT - 3);

  const thread = await assistant.openThread(f.principal, f.workspaceId, randomUUID(), null);
  const turn = await assistant.requestTurn(
    f.principal,
    f.workspaceId,
    thread.id,
    randomUUID(),
    "Answer",
    {},
  );
  await assistant.beginTurn(f.workspaceId, turn.id);
  assert.equal(
    (
      await assistant.completeTurn(f.workspaceId, turn.id, {
        text: "Grounded answer",
        sources: roots,
        tools: [],
      })
    )?.status,
    "succeeded",
  );

  await db
    .update(researchRunSources)
    .set({ content: "Changed content." })
    .where(
      and(eq(researchRunSources.workspaceId, f.workspaceId), eq(researchRunSources.id, f.sourceId)),
    );
  await assert.rejects(
    db.transaction((tx) =>
      validateSources(tx, f.principal, f.workspaceId, [root], sourceValidationBudget(true)),
    ),
    (error: unknown) => error instanceof WorkspaceError && error.code === "conflict",
  );
});

void test("read accounting and publication share the exact independent research-work bound and cache identities", async () => {
  const f = await publication();
  const assistant = createAssistantRepository(db);
  const originalCitation = f.finding.citations[0]!;
  const findings = Array.from({ length: 29 }, (_, index) => ({
    ...f.finding,
    id: randomUUID(),
    citations: Array.from({ length: index === 28 ? 2 : 8 }, () => ({
      ...originalCitation,
      sourceId: randomUUID(),
    })),
  }));
  const report = { ...f.report, findings };
  await db.insert(researchRunSources).values(
    findings.flatMap((finding) =>
      finding.citations.map((citation) => ({
        workspaceId: f.workspaceId,
        runId: f.key.runId,
        id: citation.sourceId,
        requestedUrl: citation.url,
        url: citation.url,
        retrievedAt: new Date(citation.retrievedAt),
        digest: "a".repeat(64),
        content: citation.excerpt,
      })),
    ),
  );
  await db.insert(researchRunFindings).values(
    findings.map((finding) => ({
      workspaceId: f.workspaceId,
      runId: f.key.runId,
      ...finding,
    })),
  );
  await db
    .update(researchRuns)
    .set({ report })
    .where(and(eq(researchRuns.workspaceId, f.workspaceId), eq(researchRuns.id, f.key.runId)));
  const root: AssistantSource = {
    kind: "research-report",
    id: f.key.runId,
    label: "Report",
    researchRunId: f.key.runId,
    researchReportVersion: "research-report-v1",
    researchReportDigest: fingerprint(report),
  };
  const finding = await db.transaction((tx) =>
    publishedFindingSource(tx, f.workspaceId, f.key.runId, fingerprint(report), findings[0]!),
  );
  const closures = await assistant.readDependencies(f.principal, f.workspaceId, [root, finding]);
  const accounting = new Set(closures.flatMap((closure) => closure.validationDependencies ?? []));
  assert.equal(accounting.size, ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT);
  const budget = sourceValidationBudget(true);
  await db.transaction((tx) =>
    validateSources(tx, f.principal, f.workspaceId, [root, finding], budget),
  );
  assert.equal(budget.researchRemaining, 0);
  assert.equal(budget.remaining, 254, "internal research work is not a public source identity");

  const added = { ...originalCitation, sourceId: randomUUID() };
  findings.at(-1)!.citations.push(added);
  await db.insert(researchRunSources).values({
    workspaceId: f.workspaceId,
    runId: f.key.runId,
    id: added.sourceId,
    requestedUrl: added.url,
    url: added.url,
    retrievedAt: new Date(added.retrievedAt),
    digest: "a".repeat(64),
    content: added.excerpt,
  });
  await db
    .update(researchRunFindings)
    .set({ citations: findings.at(-1)!.citations })
    .where(
      and(
        eq(researchRunFindings.workspaceId, f.workspaceId),
        eq(researchRunFindings.id, findings.at(-1)!.id),
      ),
    );
  await db
    .update(researchRuns)
    .set({ report })
    .where(and(eq(researchRuns.workspaceId, f.workspaceId), eq(researchRuns.id, f.key.runId)));
  const overflow = { ...root, researchReportDigest: fingerprint(report) };
  const capacity = (error: unknown) =>
    error instanceof WorkspaceError &&
    error.code === "conflict" &&
    /research validation dependencies/.test(error.message);
  await assert.rejects(
    assistant.readDependencies(f.principal, f.workspaceId, [overflow]),
    capacity,
  );
  await assert.rejects(
    db.transaction((tx) =>
      validateSources(tx, f.principal, f.workspaceId, [overflow], sourceValidationBudget(true)),
    ),
    capacity,
  );
});

async function summaryPublication(attributed = false) {
  const owner = await workspace();
  const subjects = await Promise.all(
    [0, 1, 2].map(() => repository.savePerson(owner.principal, owner.workspaceId, person())),
  );
  subjects.sort((a, b) => a.id.localeCompare(b.id));
  const [subject, secondary, unrelated] = subjects;
  const savedNote = await repository.saveNote(owner.principal, owner.workspaceId, note());
  const recordingId = randomUUID();
  const processingId = randomUUID();
  await db.insert(recordings).values({
    workspaceId: owner.workspaceId,
    id: recordingId,
    noteId: savedNote.id,
    actorId: owner.principal.id,
    sha256: "a".repeat(64),
    bytes: 20,
    mimeType: "audio/webm",
    durationSeconds: 20,
    objectKey: `${owner.workspaceId}/recording`,
    status: "ready",
  });
  await db.insert(processingRuns).values({
    workspaceId: owner.workspaceId,
    id: processingId,
    noteId: savedNote.id,
    recordingId,
    actorId: owner.principal.id,
    config: { model: "test", transcriptionModel: "test" },
    status: "succeeded",
    transcriptGeneration: 1,
  });
  const utteranceId = randomUUID();
  const secondaryUtteranceId = randomUUID();
  await db.insert(transcriptUtterances).values([
    {
      workspaceId: owner.workspaceId,
      runId: processingId,
      id: utteranceId,
      sequence: 0,
      text: attributed
        ? "I work for Example Organization. They sell widgets. We worked with them."
        : "Ada works for Example Organization.",
      speakerLabel: "SPEAKER_00",
      startSeconds: 0,
      endSeconds: 5,
    },
    {
      workspaceId: owner.workspaceId,
      runId: processingId,
      id: secondaryUtteranceId,
      sequence: 1,
      text: attributed ? "Example Organization sells widgets." : "We work together.",
      speakerLabel: "SPEAKER_01",
      startSeconds: 5,
      endSeconds: 10,
    },
  ]);
  const corrections = createTranscriptCorrectionRepository(db);
  for (const [id, personId] of [
    [utteranceId, subject!.id],
    [secondaryUtteranceId, secondary!.id],
  ] as const) {
    await corrections.command(owner.principal, owner.workspaceId, savedNote.id, processingId, {
      kind: "assign",
      commandId: randomUUID(),
      targets: [{ id, expectedAttributionRevision: 0 }],
      assignment: { kind: "person", personId },
    });
  }
  const analysis = createAnalysisRepository(db);
  const job = await analysis.request(
    owner.principal,
    owner.workspaceId,
    { commandId: randomUUID(), noteId: savedNote.id },
    summaryPolicy("@cf/test/summary"),
  );
  const context = await analysis.prepareContext(owner.workspaceId, job.id);
  const reference = {
    snapshotId: context.snapshotId,
    objectKey: `analysis/${owner.workspaceId}/${context.snapshotId}/context.json`,
    checksum: createHash("sha256").update(JSON.stringify(context)).digest("hex"),
    source: context.source,
    noteRevision: context.noteRevision,
    profiles: context.people.map(({ personId, revision }) => ({ personId, revision })),
  };
  await analysis.pinContext(owner.workspaceId, job.id, reference);
  const citations = [
    {
      evidenceId: context.passages[0]!.evidenceId,
      quote: context.passages[0]!.text,
    },
  ];
  const manifest: SummaryResearchTargets = {
    version: attributed ? "summary-research-v2" : "summary-research-v1",
    coverage: "complete" as const,
    gaps: [],
    people: [
      { key: "primary", name: "Primary", personId: subject!.id, citations },
      { key: "secondary", name: "Secondary", personId: secondary!.id, citations },
    ],
    claims: [
      {
        key: "primary_only",
        statement: "Which organization employs the primary?",
        personKeys: ["primary"],
        citations,
      },
      {
        key: "shared",
        statement: "Where do both people work?",
        personKeys: ["primary", "secondary"],
        citations,
      },
    ],
  };
  if (attributed) {
    const entityCitations = [
      ...citations,
      { evidenceId: context.passages[1]!.evidenceId, quote: context.passages[1]!.text },
    ];
    manifest.claims = [
      { ...manifest.claims[0]!, speakerIds: [subject!.id] },
      {
        key: "widgets",
        statement: "They sell widgets.",
        personKeys: [],
        speakerIds: [subject!.id, secondary!.id],
        entitySubjects: ["Example Organization"],
        citations: entityCitations,
      },
      {
        key: "long_entity_list",
        statement: "These organizations sell widgets.",
        personKeys: [],
        entitySubjects: Array.from(
          { length: 12 },
          (_, i) => `Organization ${i} ${"x".repeat(170)}`,
        ),
        citations,
      },
      {
        key: "partner",
        statement: "The primary worked with an unidentified partner.",
        personKeys: ["primary"],
        speakerIds: [subject!.id],
        needsClarification: "Who was the partner?",
        citations,
      },
    ];
  }
  const summary = await analysis.publish(
    owner.workspaceId,
    job.id,
    reference,
    {
      quickSummary: [{ text: "They discussed work.", citations }],
      detailedSummary: [],
      keywords: [],
      decisions: [],
      nextSteps: [],
      keyMoments: [],
      participants: [],
      engagement: { observations: [], limitations: [] },
      agendaAssessment: [],
      memoryCandidates: [],
      overlapFindings: [],
      uncertainties: [],
    },
    manifest,
  );
  assert.ok(summary);
  const [event] = await db
    .select()
    .from(applicationEvents)
    .where(eq(applicationEvents.id, summary.id));
  assert.ok(event);
  await admitSummaryResearch(db, event.payload, policy);
  const assignments = await db
    .select()
    .from(summaryResearchTargets)
    .where(
      and(
        eq(summaryResearchTargets.summaryId, summary.id),
        eq(summaryResearchTargets.kind, "assignment"),
      ),
    );
  const assignment = assignments.find((row) => row.payload?.personId === subject!.id);
  assert.ok(assignment?.runId, assignment?.reason ?? "Admission must succeed");
  return {
    ...(await completePublication(owner, subject!, assignment.runId)),
    secondary: secondary!,
    unrelated: unrelated!,
    summary,
    manifest,
    assignments,
    event: event.payload,
  };
}

void test("Summary-origin research accounting includes shared manifest and subject-ledger work", async () => {
  const f = await summaryPublication();
  const assistant = createAssistantRepository(db);
  const finding = await db.transaction((tx) =>
    publishedFindingSource(tx, f.workspaceId, f.key.runId, fingerprint(f.report), f.finding),
  );
  const report: AssistantSource = {
    kind: "research-report",
    id: f.key.runId,
    label: "Report",
    researchRunId: f.key.runId,
    researchReportVersion: "research-report-v1",
    researchReportDigest: fingerprint(f.report),
  };
  const closure = await assistant.readDependencies(f.principal, f.workspaceId, [report, finding]);
  const keys = new Set(closure.flatMap((entry) => entry.validationDependencies ?? []));
  assert.ok([...keys].some((key) => key.startsWith("manifest:")));
  assert.ok([...keys].some((key) => key.startsWith("subject-ledger:")));
  const budget = sourceValidationBudget(true);
  await db.transaction((tx) =>
    validateSources(tx, f.principal, f.workspaceId, [report, finding], budget),
  );
  assert.equal(
    keys.size,
    ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT - budget.researchRemaining!,
  );
});

void test("publication replay shares the existing memory lifecycle without resurrecting invalidations", async () => {
  const fixture = await publication();
  const args = [fixture.principal, fixture.workspaceId, fixture.key.runId] as const;
  const [first, concurrent] = await Promise.all([
    memory.rememberPublishedRun(...args),
    memory.rememberPublishedRun(...args),
  ]);
  assert.equal(first.length, 1);
  assert.deepEqual(concurrent, first);
  assert.equal(first[0]!.subjectId, fixture.subject.id);
  assert.equal(first[0]!.sources[0]!.kind, "research-finding");
  assert.equal(first[0]!.provenance, "source-supported");
  assert.deepEqual(
    await knowledge.recall(fixture.principal, fixture.workspaceId, "Example", fixture.subject.id),
    first,
  );
  const invalidated = await knowledge.invalidateMemory(
    fixture.principal,
    fixture.workspaceId,
    first[0]!.id,
    1,
    "User requested forgetting.",
    randomUUID(),
  );
  assert.deepEqual(await memory.rememberPublishedRun(...args), [invalidated]);
  assert.deepEqual(
    await knowledge.recall(fixture.principal, fixture.workspaceId, "", fixture.subject.id),
    [],
  );
  const revisions = await db
    .select()
    .from(assistantMemoryRevisions)
    .where(eq(assistantMemoryRevisions.memoryId, first[0]!.id));
  assert.equal(revisions.length, 2);
  const [unchanged] = await db.select().from(people).where(eq(people.id, fixture.subject.id));
  assert.equal(unchanged!.revision, fixture.subject.revision);
});

void test("deductions remain research-only and completed publication is mandatory", async () => {
  const fixture = await publication("deduction");
  const args = [fixture.principal, fixture.workspaceId, fixture.key.runId] as const;
  assert.deepEqual(await memory.rememberPublishedRun(...args), []);
  await db
    .update(researchRuns)
    .set({ status: "running", stage: "analyzing", report: null })
    .where(eq(researchRuns.id, fixture.key.runId));
  await assert.rejects(memory.rememberPublishedRun(...args), WorkspaceError);
});

void test("run ownership and membership fence recall and automatic writes", async () => {
  const fixture = await publication();
  const other = await workspace();
  await db.insert(workspaceMemberships).values({
    workspaceId: fixture.workspaceId,
    userId: other.principal.id,
    role: "owner",
  });
  await assert.rejects(
    memory.rememberPublishedRun(other.principal, fixture.workspaceId, fixture.key.runId),
    WorkspaceError,
  );
  await assert.rejects(
    memory.recall({ workspaceId: other.workspaceId, runId: fixture.key.runId, query: "" }),
    WorkspaceError,
  );
  await db
    .update(workspaceMemberships)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(workspaceMemberships.workspaceId, fixture.workspaceId),
        eq(workspaceMemberships.userId, fixture.principal.id),
      ),
    );
  await assert.rejects(
    memory.rememberPublishedRun(fixture.principal, fixture.workspaceId, fixture.key.runId),
    WorkspaceError,
  );
});

void test("read-time validation rejects changed report, finding and snapshot versions", async () => {
  for (const changed of ["report", "finding", "snapshot"] as const) {
    const fixture = await publication();
    const args = [fixture.principal, fixture.workspaceId, fixture.key.runId] as const;
    assert.equal((await memory.rememberPublishedRun(...args)).length, 1);
    if (changed === "report") {
      await db
        .update(researchRuns)
        .set({
          report: { ...fixture.report, answer: "Changed answer." },
        })
        .where(eq(researchRuns.id, fixture.key.runId));
    } else if (changed === "finding") {
      await db
        .update(researchRunFindings)
        .set({ statement: "Changed statement." })
        .where(eq(researchRunFindings.id, fixture.finding.id));
    } else {
      await db
        .update(researchRunSources)
        .set({ digest: "b".repeat(64) })
        .where(eq(researchRunSources.id, fixture.sourceId));
    }
    assert.deepEqual(
      await knowledge.recall(fixture.principal, fixture.workspaceId, "", fixture.subject.id),
      [],
    );
  }
});

void test("exact passage validation rejects stale citations and deleted subjects", async () => {
  const fixture = await publication();
  const args = [fixture.principal, fixture.workspaceId, fixture.key.runId] as const;
  await db
    .update(researchRunSources)
    .set({ content: "Different evidence." })
    .where(eq(researchRunSources.id, fixture.sourceId));
  await assert.rejects(memory.rememberPublishedRun(...args), WorkspaceError);
  await db.update(people).set({ deletedAt: new Date() }).where(eq(people.id, fixture.subject.id));
  await assert.rejects(
    knowledge.recall(fixture.principal, fixture.workspaceId, "", fixture.subject.id),
    WorkspaceError,
  );
});

void test("research recall derives its subject and owner from an active run and bounds results", async () => {
  const fixture = await publication();
  await memory.rememberPublishedRun(fixture.principal, fixture.workspaceId, fixture.key.runId);
  const otherSubject = await repository.savePerson(
    fixture.principal,
    fixture.workspaceId,
    person(),
  );
  await knowledge.remember(fixture.principal, fixture.workspaceId, {
    operationId: randomUUID(),
    subjectId: otherSubject.id,
    kind: "claim",
    content: "Another person's private remembered context.",
    provenance: "user-stated",
    sources: [],
    expiresAt: null,
  });
  const active = await runs.request(
    fixture.principal,
    {
      workspaceId: fixture.workspaceId,
      commandId: randomUUID(),
      question: "What additional evidence supports this person's work?",
      subquestions: [],
      sourceUrls: ["https://example.org/person"],
      discoverSources: false,
      personId: fixture.subject.id,
      expectedProfileRevision: fixture.subject.revision,
      expectedContactRevision: 0,
    },
    policy,
  );
  const input = { workspaceId: fixture.workspaceId, runId: active.id, query: "", limit: 1 };
  await runs.claim({ workspaceId: fixture.workspaceId, runId: active.id });
  const recalled = await memory.recall(input);
  assert.equal(recalled.length, 1);
  assert.equal(recalled[0]!.subjectId, fixture.subject.id);
  await assert.rejects(memory.recall({ ...input, limit: 11 }));
  await db
    .update(people)
    .set({ revision: fixture.subject.revision + 1 })
    .where(eq(people.id, fixture.subject.id));
  await assert.rejects(memory.recall(input), WorkspaceError);
  await db
    .update(people)
    .set({ revision: fixture.subject.revision })
    .where(eq(people.id, fixture.subject.id));
  await db.insert(contactDetails).values({
    workspaceId: fixture.workspaceId,
    personId: fixture.subject.id,
    role: "Authored role",
  });
  await assert.rejects(memory.recall(input), WorkspaceError);
  await db.update(researchRuns).set({ status: "cancelled" }).where(eq(researchRuns.id, active.id));
  await assert.rejects(memory.recall(input), WorkspaceError);
});

void test("automatic writes require pinned profile revisions while historical memories remain readable", async () => {
  for (const changed of ["person", "contact"] as const) {
    const fixture = await publication();
    const args = [fixture.principal, fixture.workspaceId, fixture.key.runId] as const;
    const original = await memory.rememberPublishedRun(...args);
    if (changed === "person") {
      await db
        .update(people)
        .set({ revision: fixture.subject.revision + 1 })
        .where(eq(people.id, fixture.subject.id));
    } else {
      await db.insert(contactDetails).values({
        workspaceId: fixture.workspaceId,
        personId: fixture.subject.id,
        role: "Authored role",
      });
    }
    await assert.rejects(memory.rememberPublishedRun(...args), WorkspaceError);
    assert.deepEqual(
      await knowledge.recall(fixture.principal, fixture.workspaceId, "", fixture.subject.id),
      original,
    );
  }
});

void test("automatic memories preserve per-fact expiry from the published citation timestamps", async () => {
  const fixture = await publication("direct-evidence", 30);
  const args = [fixture.principal, fixture.workspaceId, fixture.key.runId] as const;
  const [saved] = await memory.rememberPublishedRun(...args);
  assert.equal(saved!.expiresAt, "2026-12-29T00:00:00.000Z");
  assert.deepEqual(await memory.rememberPublishedRun(...args), [saved]);
});

void test("fabricated summary origins fence new memory work and invalidate source provenance", async () => {
  const fixture = await publication();
  const args = [fixture.principal, fixture.workspaceId, fixture.key.runId] as const;
  await memory.rememberPublishedRun(...args);
  const [savedRun] = await db
    .select()
    .from(researchRuns)
    .where(eq(researchRuns.id, fixture.key.runId));

  await db
    .update(researchRuns)
    .set({
      payload: {
        ...(savedRun!.payload as Record<string, unknown>),
        summaryOrigin: {
          summaryId: randomUUID(),
          snapshotId: randomUUID(),
          targetKeys: ["current_role"],
        },
      },
    })
    .where(eq(researchRuns.id, fixture.key.runId));
  await assert.rejects(
    memory.rememberPublishedRun(...args),
    (error: unknown) =>
      error instanceof ObsoleteResearchMemorySourceError && error.reason === "summary-source",
  );
  assert.deepEqual(
    await knowledge.recall(fixture.principal, fixture.workspaceId, "", fixture.subject.id),
    [],
  );
  await db
    .update(researchRuns)
    .set({ status: "running", stage: "analyzing", report: null })
    .where(eq(researchRuns.id, fixture.key.runId));
  await assert.rejects(
    memory.recall({ workspaceId: fixture.workspaceId, runId: fixture.key.runId, query: "" }),
    (error: unknown) =>
      error instanceof ObsoleteResearchMemorySourceError && error.reason === "summary-source",
  );
});

void test("Summary findings fan out only to canonical claim subjects and preserve primary receipt identities", async () => {
  const fixture = await summaryPublication();
  const args = [fixture.principal, fixture.workspaceId, fixture.key.runId] as const;
  const [first, replay] = await Promise.all([
    memory.rememberPublishedRun(...args),
    memory.rememberPublishedRun(...args),
  ]);
  assert.equal(first.length, 3);
  assert.deepEqual(replay, first);
  const primary = first.filter((entry) => entry.subjectId === fixture.subject.id);
  const secondary = first.filter((entry) => entry.subjectId === fixture.secondary.id);
  assert.equal(primary.length, 2);
  assert.equal(secondary.length, 1);
  for (const finding of fixture.report.findings) {
    const operationId = deterministicId(
      fixture.workspaceId,
      fixture.key.runId,
      `research-memory-v1:${fingerprint(fixture.report)}:${finding.id}`,
    );
    assert.ok(
      primary.some(
        (entry) => entry.id === deterministicId(fixture.workspaceId, operationId, "memory"),
      ),
    );
  }
  assert.deepEqual(
    await knowledge.recall(fixture.principal, fixture.workspaceId, "", fixture.secondary.id),
    secondary,
  );
  const invalidated = await knowledge.invalidateMemory(
    fixture.principal,
    fixture.workspaceId,
    secondary[0]!.id,
    1,
    "Forget shared finding",
    randomUUID(),
  );
  assert.ok(
    (await memory.rememberPublishedRun(...args)).some(
      (entry) => entry.id === invalidated.id && entry.status === "invalidated",
    ),
  );
  // The Summary's secondary profile revision fences new delivery, but not historical evidence.
  await db
    .update(people)
    .set({ revision: fixture.secondary.revision + 1 })
    .where(eq(people.id, fixture.secondary.id));
  await assert.rejects(memory.rememberPublishedRun(...args), ObsoleteResearchMemorySourceError);
  assert.equal(
    (await knowledge.recall(fixture.principal, fixture.workspaceId, "", fixture.subject.id)).length,
    2,
  );
});

void test("an attributed Summary admits an entity and a personal fact independently of a claim needing clarification", async () => {
  const fixture = await summaryPublication(true);
  const { workspaceId, principal, summary, subject, secondary, assignments } = fixture;
  const ledger = () =>
    db
      .select()
      .from(summaryResearchTargets)
      .where(eq(summaryResearchTargets.summaryId, summary.id))
      .orderBy(summaryResearchTargets.key);
  const original = await ledger();
  const withheld = original.find((row) => row.key === "claim:partner");
  assert.equal(withheld?.status, "unresolved");
  assert.equal(withheld.reason, "Who was the partner?");
  assert.equal(withheld.runId, null);
  const overCapacity = original.find((row) => row.key === "claim:long_entity_list");
  assert.equal(overCapacity?.status, "blocked");
  assert.match(overCapacity.reason!, /exceed the research question limit/);
  assert.equal(assignments.length, 2);
  const entity = assignments.find((row) => row.key === "assignment:claim:widgets:0");
  assert.ok(entity?.runId);
  assert.equal(entity.payload?.personId, null);
  assert.equal(
    entity.payload.question,
    "They sell widgets.\nResearch subjects: Example Organization",
  );
  assert.deepEqual(entity.personIds, []);
  assert.deepEqual(entity.targetKeys, ["widgets"]);
  await admitSummaryResearch(db, fixture.event, policy);
  assert.deepEqual(await ledger(), original);

  const personalMemory = await memory.rememberPublishedRun(
    principal,
    workspaceId,
    fixture.key.runId,
  );
  assert.deepEqual(
    personalMemory.map((item) => item.subjectId),
    [subject.id],
  );
  assert.deepEqual(
    await memory.rememberPublishedRun(principal, workspaceId, fixture.key.runId),
    personalMemory,
  );
  const entityPublication = await completePublication(
    fixture,
    subject,
    entity.runId,
    "direct-evidence",
    "Example Organization sells widgets.",
  );
  assert.equal(entityPublication.finding.question, entity.payload.question);
  assert.deepEqual(await memory.rememberPublishedRun(principal, workspaceId, entity.runId), []);
  const entitySource = await db.transaction((tx) =>
    publishedFindingSource(
      tx,
      workspaceId,
      entityPublication.key.runId,
      fingerprint(entityPublication.report),
      entityPublication.finding,
    ),
  );
  const history = createContactResearchHistoryRepository(db);
  for (const speakerId of [subject.id, secondary.id]) {
    await assert.rejects(
      knowledge.remember(principal, workspaceId, {
        operationId: randomUUID(),
        subjectId: speakerId,
        content: entityPublication.report.answer,
        provenance: "source-supported",
        kind: "claim",
        expiresAt: null,
        sources: [entitySource],
      }),
      /Research memory subject does not match its finding/,
    );
    const entries = await history.list(principal, workspaceId, speakerId);
    assert.deepEqual(
      entries.map((entry) => entry.kind === "run" && entry.run.id),
      speakerId === subject.id ? [fixture.key.runId] : [],
    );
    assert.deepEqual(
      await knowledge.recall(principal, workspaceId, "", speakerId),
      speakerId === subject.id ? personalMemory : [],
    );
  }
});

void test("remember and revision cannot attach a valid finding to an unrelated subject", async () => {
  const fixture = await summaryPublication();
  const saved = await memory.rememberPublishedRun(
    fixture.principal,
    fixture.workspaceId,
    fixture.key.runId,
  );
  const primaryOnly = saved.find(
    (entry) =>
      entry.sources[0]!.id === fixture.report.findings[0]!.id &&
      entry.subjectId === fixture.subject.id,
  )!;
  const shared = saved.find((entry) => entry.subjectId === fixture.secondary.id)!;
  for (const context of [
    undefined,
    {
      researchRunId: fixture.key.runId,
      researchReportDigest: fingerprint(fixture.report),
    },
  ]) {
    await assert.rejects(
      knowledge.remember(
        fixture.principal,
        fixture.workspaceId,
        {
          operationId: randomUUID(),
          subjectId: fixture.secondary.id,
          kind: "claim",
          content: primaryOnly.content,
          provenance: "source-supported",
          sources: primaryOnly.sources,
          expiresAt: primaryOnly.expiresAt,
        },
        context,
      ),
      WorkspaceError,
    );
  }
  await assert.rejects(
    knowledge.reviseMemory(
      fixture.principal,
      fixture.workspaceId,
      shared.id,
      shared.revision,
      primaryOnly.content,
      primaryOnly.sources,
      "Wrong claim subject",
      randomUUID(),
    ),
    WorkspaceError,
  );
  await assert.rejects(
    knowledge.remember(fixture.principal, fixture.workspaceId, {
      operationId: randomUUID(),
      subjectId: fixture.unrelated.id,
      kind: "claim",
      content: shared.content,
      provenance: "source-supported",
      sources: shared.sources,
      expiresAt: null,
    }),
    WorkspaceError,
  );
  const revised = await knowledge.reviseMemory(
    fixture.principal,
    fixture.workspaceId,
    shared.id,
    shared.revision,
    shared.content,
    shared.sources,
    "Keep the same sourced claim",
    randomUUID(),
  );
  assert.equal(revised.revision, 2);
});

void test("manifest and admitted ledger must agree on secondary subjects at write and read time", async () => {
  for (const change of ["ledger", "manifest", "mapping", "deleted"] as const) {
    const fixture = await summaryPublication();
    const args = [fixture.principal, fixture.workspaceId, fixture.key.runId] as const;
    await memory.rememberPublishedRun(...args);
    if (change === "ledger") {
      await db
        .update(summaryResearchTargets)
        .set({ personIds: [fixture.subject.id, fixture.unrelated.id] })
        .where(
          and(
            eq(summaryResearchTargets.summaryId, fixture.summary.id),
            eq(summaryResearchTargets.key, "claim:shared"),
          ),
        );
    } else if (change === "manifest") {
      const manifest = structuredClone(fixture.manifest);
      manifest.people[1]!.personId = fixture.unrelated.id;
      await db
        .update(noteSummaries)
        .set({ researchTargets: manifest })
        .where(eq(noteSummaries.id, fixture.summary.id));
    } else if (change === "mapping") {
      const [run] = await db
        .select()
        .from(researchRuns)
        .where(eq(researchRuns.id, fixture.key.runId));
      const payload = run!.payload as { factQuestions: { key: string; questionId: string }[] };
      payload.factQuestions[1]!.key = "invented";
      await db.update(researchRuns).set({ payload }).where(eq(researchRuns.id, fixture.key.runId));
    } else {
      await db
        .update(people)
        .set({ deletedAt: new Date() })
        .where(eq(people.id, fixture.secondary.id));
    }
    await assert.rejects(memory.rememberPublishedRun(...args), WorkspaceError);
    if (change !== "deleted") {
      assert.deepEqual(
        await knowledge.recall(fixture.principal, fixture.workspaceId, "", fixture.secondary.id),
        [],
      );
    }
  }
});

void test("research report expansion spends its independent budget and reuses snapshot reads", async () => {
  const fixture = await publication();
  const source: AssistantSource = {
    kind: "research-report",
    id: fixture.key.runId,
    label: "Report",
    researchRunId: fixture.key.runId,
    researchReportVersion: "research-report-v1",
    researchReportDigest: fingerprint(fixture.report),
  };
  const insufficient = sourceValidationBudget();
  insufficient.remaining = 1;
  insufficient.researchRemaining = 2; // publication + finding; snapshot must be rejected.
  await assert.rejects(
    db.transaction((tx) =>
      validateSources(tx, fixture.principal, fixture.workspaceId, [source], insufficient),
    ),
    WorkspaceError,
  );
  assert.equal(insufficient.research?.snapshots.size, 0);

  const budget = sourceValidationBudget();
  budget.remaining = 30; // Existing non-memoized caller charges each root occurrence.
  budget.researchRemaining = 3; // One publication/finding/snapshot, shared across roots.
  await db.transaction((tx) =>
    validateSources(
      tx,
      fixture.principal,
      fixture.workspaceId,
      Array.from({ length: 30 }, (_, index) => ({ ...source, label: `Report ${index}` })),
      budget,
    ),
  );
  assert.equal(budget.remaining, 0);
  assert.equal(budget.researchRemaining, 0);
  assert.equal(budget.research?.publications.size, 1);
  assert.equal(budget.research?.findings.size, 1);
  assert.equal(budget.research?.snapshots.size, 1);
});

void test("obsolete research memory events complete while unrelated evidence conflicts retry", async () => {
  for (const change of ["profile", "summary", "evidence"] as const) {
    const fixture = await publication();
    if (change === "profile") {
      await db
        .update(people)
        .set({ revision: fixture.subject.revision + 1 })
        .where(eq(people.id, fixture.subject.id));
    } else if (change === "summary") {
      const [run] = await db
        .select()
        .from(researchRuns)
        .where(eq(researchRuns.id, fixture.key.runId));
      await db
        .update(researchRuns)
        .set({
          payload: {
            ...(run!.payload as Record<string, unknown>),
            summaryOrigin: {
              summaryId: randomUUID(),
              snapshotId: randomUUID(),
              targetKeys: ["role"],
            },
          },
        })
        .where(eq(researchRuns.id, fixture.key.runId));
    } else {
      await db
        .update(researchRunSources)
        .set({ content: "Corrupted citation evidence." })
        .where(eq(researchRunSources.id, fixture.sourceId));
    }
    const [delivery] = await db
      .select()
      .from(eventDeliveries)
      .where(
        and(
          eq(eventDeliveries.workspaceId, fixture.workspaceId),
          eq(eventDeliveries.eventId, fixture.key.runId),
          eq(eventDeliveries.subscriber, "research-memory-v1"),
        ),
      );
    assert.ok(delivery);
    await consumeEventDelivery(
      {
        HYPERDRIVE: { connectionString: process.env.TEST_DATABASE_URL! } as Hyperdrive,
      },
      { deliveryId: delivery.id },
    );
    const [after] = await db
      .select()
      .from(eventDeliveries)
      .where(eq(eventDeliveries.id, delivery.id));
    assert.equal(after!.status, change === "evidence" ? "pending" : "completed");
    assert.equal(after!.attempts, 1);
    assert.equal(after!.completedAt !== null, change !== "evidence");
  }
});
