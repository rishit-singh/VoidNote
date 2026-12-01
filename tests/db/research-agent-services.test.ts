import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";

import { createResearchAgentServices } from "../../src/ai/research/agent-services";
import { createResearchWorkflowTools } from "../../src/ai/research/agent/tools";
import type { ResearchRunEnvironment } from "../../src/ai/research/runs/environment";
import { summaryPolicy } from "../../src/ai/runtime";
import { createAnalysisRepository } from "../../src/db/analysis";
import {
  processingRuns,
  recordings,
  transcriptUtterances,
  workspaceMemberships,
} from "../../src/db/schema";
import { pinResearchRunPolicy } from "../../src/config/research-runs";
import { inferenceUsage } from "../../src/db/usage-schema";
import { createResearchRunsRepository } from "../../src/db/research/runs";
import { db, note, repository, setupDatabase, teardownDatabase, workspace } from "./fixture";

before(setupDatabase);
after(teardownDatabase);

function testEnvironment(): ResearchRunEnvironment {
  const connectionString = process.env.TEST_DATABASE_URL!;
  const url = new URL(connectionString);
  return {
    RESEARCH_ENABLED: "true",
    RESEARCH_AGENT_ENABLED: "true",
    HYPERDRIVE: {
      connectionString,
      host: url.hostname,
      ip: "127.0.0.1",
      port: Number(url.port || 5432),
      user: url.username,
      password: url.password,
      database: url.pathname.slice(1),
      connect() {
        throw new Error("This test uses the Postgres connection-string adapter.");
      },
    },
  };
}

void test("real service adapters revise draft findings, publish cited evidence, and replay the receipt", async () => {
  const env = testEnvironment();
  const member = await workspace();
  const runs = createResearchRunsRepository(db);
  const policy = pinResearchRunPolicy(
    {
      version: "research-v1",
      promptVersion: "research-extract-v2",
      provider: "workers-ai",
      model: "isolated-test-model",
    },
    "research-agent-v2",
  );
  const sourceUrl = "https://example.org/primary";
  const run = await runs.request(
    member.principal,
    {
      workspaceId: member.workspaceId,
      commandId: randomUUID(),
      question: "When did the program launch?",
      subquestions: [],
      sourceUrls: [sourceUrl],
      discoverSources: false,
    },
    policy,
  );
  const key = { workspaceId: member.workspaceId, runId: run.id };
  const services = createResearchAgentServices(env);
  assert.equal(await services.beginRun(key), true);
  const { scope } = await services.execution(key);
  const admission = { ...scope, requestId: randomUUID(), inputTokenBound: 100 };
  await services.admitModelRequest(admission, policy);
  const [usage] = await db
    .select()
    .from(inferenceUsage)
    .where(
      and(
        eq(inferenceUsage.workspaceId, member.workspaceId),
        eq(inferenceUsage.requestId, admission.requestId),
      ),
    );
  assert.ok(usage);
  assert.equal(usage.model, policy.model);
  assert.equal(usage.inputTokenBound, 100);
  assert.equal(usage.maxOutputTokens, policy.maxOutputTokens);
  assert.equal(usage.settledAt, null);
  await assert.rejects(services.admitModelRequest(admission, policy), /cannot be resubmitted/);
  const questionId = scope.questions[0]!.id;
  const draft = {
    questionId,
    outcome: "insufficient-evidence",
    statement: null,
    classification: null,
    explanation: "The launch date still needs primary evidence.",
    citations: [],
  };
  const recorded = await services.executeTool(
    "record_findings",
    { findings: [draft], gaps: ["Need a launch date."] },
    { ...scope, operationId: randomUUID() },
  );
  assert.deepEqual(recorded, { ok: true, recorded: 1, gaps: 1 });
  assert.equal((await runs.loadWork(key))!.findings.length, 0);

  const text = "The program launched on 12 November 2026.";
  const source = {
    id: randomUUID(),
    requestedUrl: sourceUrl,
    url: sourceUrl,
    retrievedAt: new Date().toISOString(),
    digest: createHash("sha256").update(text).digest("hex"),
    text,
  };
  assert.equal(await runs.saveSource(key, source), true);
  const report = {
    answer: text,
    quality: "answered",
    stopReason: "evidence-sufficient",
    gaps: [],
    findings: [
      {
        questionId,
        outcome: "supported",
        statement: text,
        classification: "direct-evidence",
        explanation: "The primary source states the launch date.",
        citations: [
          {
            sourceId: source.id,
            url: sourceUrl,
            retrievedAt: source.retrievedAt,
            startOffset: 0,
            endOffset: text.length,
            excerpt: text,
          },
        ],
      },
    ],
  };
  const operationId = randomUUID();
  const receipt = await services.publishReport(scope, report, operationId);
  assert.deepEqual(receipt, { published: true, receiptId: operationId });
  assert.deepEqual(await services.publishReport(scope, report, operationId), receipt);
  const saved = await runs.get(member.principal, member.workspaceId, run.id);
  assert.equal(saved.status, "completed");
  assert.equal(saved.report?.answer, text);
  assert.equal(saved.report?.findings[0]?.citations[0]?.excerpt, text);
});

void test("real service publishes an honest four-question report without retrieved evidence", async () => {
  const env = testEnvironment();
  const member = await workspace();
  const runs = createResearchRunsRepository(db);
  const policy = pinResearchRunPolicy(
    {
      version: "research-v1",
      promptVersion: "research-extract-v2",
      provider: "workers-ai",
      model: "isolated-test-model",
    },
    "research-agent-v2",
  );
  const run = await runs.request(
    member.principal,
    {
      workspaceId: member.workspaceId,
      commandId: randomUUID(),
      question: "Investigate the program status and evidence limits.",
      subquestions: [
        "What is the latest status?",
        "What evidence supports it?",
        "What remains uncertain?",
      ],
      sourceUrls: ["https://example.org/unavailable-primary"],
      discoverSources: false,
    },
    policy,
  );
  const key = { workspaceId: member.workspaceId, runId: run.id };
  const services = createResearchAgentServices(env);
  assert.equal(await services.beginRun(key), true);
  const { scope } = await services.execution(key);
  assert.equal(scope.questions.length, 4);

  const report = {
    answer: "The available evidence was insufficient to establish the requested facts.",
    quality: "insufficient-evidence" as const,
    stopReason: "insufficient-evidence" as const,
    gaps: ["The attempted source retrieval failed, so no supporting evidence is available."],
    findings: scope.questions.map((question) => ({
      questionId: question.id,
      outcome: "insufficient-evidence" as const,
      statement: null,
      classification: null,
      explanation: `No retrieved source established an answer for: ${question.question}`,
      citations: [],
    })),
  };
  const failedDraft = {
    ...report,
    findings: report.findings.map((finding, index) => ({
      ...finding,
      outcome: index < 3 ? ("failed" as const) : finding.outcome,
      explanation:
        index < 3
          ? "The source retrieval failed before this question could be established."
          : finding.explanation,
    })),
  };
  const rejected = await services.publishReport(scope, failedDraft, randomUUID());
  assert.deepEqual(rejected, {
    published: false,
    reason: "invalid-citations",
    feedback: "Unresolved questions require an explained insufficient-evidence finding.",
  });

  const operationId = randomUUID();

  assert.deepEqual(await services.publishReport(scope, report, operationId), {
    published: true,
    receiptId: operationId,
  });

  const saved = await runs.get(member.principal, member.workspaceId, run.id);
  assert.equal(saved.status, "completed");
  assert.equal(saved.report?.quality, "insufficient-evidence");
  assert.equal(saved.report?.findings.length, 4);
  assert.ok(saved.report?.findings.every((finding) => finding.citations.length === 0));
  assert.equal(saved.report?.gaps[0], report.gaps[0]);
});

void test("summary-origin research verifies its snapshot at bootstrap and checks live authority on subsequent evidence reads", async () => {
  const { workspaceId, principal } = await workspace();
  const saved = await repository.saveNote(principal, workspaceId, note());
  const noteId = saved.id;
  const recordingId = randomUUID();
  const transcriptId = randomUUID();
  const text = "The program launched on Friday.";
  await db.insert(recordings).values({
    workspaceId,
    id: recordingId,
    noteId,
    actorId: principal.id,
    sha256: "a".repeat(64),
    bytes: 20,
    mimeType: "audio/webm",
    durationSeconds: 5,
    objectKey: `${workspaceId}/recording`,
    status: "ready",
  });
  await db.insert(processingRuns).values({
    workspaceId,
    id: transcriptId,
    noteId,
    recordingId,
    actorId: principal.id,
    config: { model: "test", transcriptionModel: "test" },
    status: "succeeded",
    transcriptGeneration: 1,
  });
  await db.insert(transcriptUtterances).values({
    workspaceId,
    runId: transcriptId,
    id: randomUUID(),
    sequence: 0,
    text,
    speakerLabel: "SPEAKER_00",
    startSeconds: 0,
    endSeconds: 5,
  });
  const analysis = createAnalysisRepository(db);
  const job = await analysis.request(
    principal,
    workspaceId,
    { commandId: randomUUID(), noteId },
    summaryPolicy("@cf/test/summary"),
  );
  const snapshot = await analysis.prepareContext(workspaceId, job.id);
  const body = JSON.stringify(snapshot);
  const bytes = new TextEncoder().encode(body).byteLength;
  const checksum = createHash("sha256").update(body).digest("hex");
  const reference = await analysis.pinContext(workspaceId, job.id, {
    snapshotId: snapshot.snapshotId,
    objectKey: `analysis/${workspaceId}/${job.id}/context-${checksum}.json`,
    checksum,
    source: snapshot.source,
    noteRevision: snapshot.noteRevision,
    profiles: [],
  });
  const citations = [{ evidenceId: snapshot.passages[0]!.evidenceId, quote: text }];
  const claim = { key: "date", statement: text, personKeys: [], citations };
  const summary = await analysis.publish(
    workspaceId,
    job.id,
    reference,
    {
      quickSummary: [{ text, citations }],
      detailedSummary: [{ text, citations }],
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
    { version: "summary-research-v1", coverage: "complete", people: [], gaps: [], claims: [claim] },
  );
  assert.ok(summary);
  const policy = pinResearchRunPolicy(
    {
      version: "research-v1",
      promptVersion: "research-extract-v2",
      provider: "workers-ai",
      model: "isolated-test-model",
      sourceProvider: "firecrawl",
    },
    "research-workflow-v3",
  );
  const runs = createResearchRunsRepository(db);
  const sourceUrl = "https://example.org/date";
  const run = await runs.request(
    principal,
    {
      workspaceId,
      noteId,
      commandId: randomUUID(),
      question: "When did the program launch?",
      subquestions: [],
      discoverSources: false,
      sourceUrls: [sourceUrl],
      summaryOrigin: { summaryId: summary.id, snapshotId: job.id, targetKeys: ["date"] },
    },
    policy,
  );
  const key = { workspaceId, runId: run.id };
  let snapshotGets = 0;
  let snapshotBytes = 0;
  const env = testEnvironment();
  env.RECORDING_ARTIFACTS = {
    get(key: string) {
      assert.equal(key, reference.objectKey);
      snapshotGets++;
      return Promise.resolve({
        size: bytes,
        text: () => {
          snapshotBytes += bytes;
          return Promise.resolve(body);
        },
      });
    },
  } as unknown as R2Bucket;
  const services = createResearchAgentServices(env);
  assert.equal((await services.executionState(key)).status, "queued");
  assert.equal(snapshotGets, 0);
  const { scope } = await services.execution(key);
  assert.equal(await services.beginRun(key), true);
  assert.deepEqual(scope.summaryContext?.claims, [claim]);
  assert.equal(snapshotGets, 1);
  const sourceId = randomUUID();
  await runs.saveSource(key, {
    id: sourceId,
    url: sourceUrl,
    requestedUrl: sourceUrl,
    retrievedAt: new Date().toISOString(),
    digest: createHash("sha256").update(text).digest("hex"),
    text,
  });

  const resumed = createResearchAgentServices(env);
  const { scope: resumedScope } = await resumed.execution(key);
  assert.equal(await resumed.beginRun(key), true);
  assert.deepEqual(resumedScope, scope);
  assert.equal(snapshotGets, 2);
  await resumed.admitModelRequest(
    { ...resumedScope, requestId: randomUUID(), inputTokenBound: 100 },
    policy,
  );
  const tools = createResearchWorkflowTools(resumed, resumedScope);
  const reads = Array.from({ length: 6 }, (_, startOffset) => ({
    sourceId,
    startOffset,
    limit: 1,
  }));
  const pages = await tools.evidence_read.execute(
    { reads },
    { toolCallId: "six-reads", messages: [], context: {} },
  );
  assert.ok(Array.isArray(pages));
  assert.deepEqual(
    pages.map((page: { text: string }) => page.text),
    Array.from(text.slice(0, 6)),
  );

  await db
    .update(workspaceMemberships)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, principal.id),
      ),
    );
  await assert.rejects(
    resumed.executeTool("evidence_read", reads[0], resumedScope),
    /no longer active/,
  );
  assert.equal(snapshotGets, 2);
  assert.equal(snapshotBytes, 2 * bytes);
});
