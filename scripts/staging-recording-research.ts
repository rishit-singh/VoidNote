/// <reference lib="dom" />
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { z } from "zod";
import { RPC_BASE_PATH } from "../src/config/api";
import { activityPageSchema } from "../src/contracts/activity";
import {
  savedSummarySchema,
  summaryEvidenceSchema,
  summaryOverviewSchema,
  summaryResearchStatusSchema,
} from "../src/contracts/analysis";
import { contactDetailsSchema } from "../src/contracts/contacts";
import { noteSchema } from "../src/contracts/notes";
import { personListSchema, personSchema, type PersonListItem } from "../src/contracts/people";
import {
  PROCESSING_RUN_HEADER,
  recordingOverviewSchema,
  recordingSchema,
} from "../src/contracts/recording-processing";
import { contactResearchHistoryEntrySchema } from "../src/contracts/research/contact-history";
import { researchRunDetailSchema } from "../src/contracts/research/runs";
import { correctedTranscriptPageSchema } from "../src/contracts/transcript-corrections";
import { persistedSourceMemories } from "./staging-recording-memory";

const fixtures = {
  unique: {
    name: "Ada Lovelace",
    count: 1,
    speech:
      "Ada Lovelace was born on the tenth of December, eighteen fifteen. The date of birth for Ada Lovelace was December tenth, eighteen fifteen.",
    date: /\b(?:1815-12-10|(?:Dec(?:ember)?\.?\s+(?:10(?:th)?|tenth)|(?:10(?:th)?|tenth)\s+(?:of\s+)?Dec(?:ember)?\.?)[,\s]+(?:1815|eighteen fifteen))\b/i,
  },
  duplicate: {
    name: "Grace Hopper",
    count: 2,
    speech:
      "Grace Hopper was born on the ninth of December, nineteen oh six. The date of birth for Grace Hopper was December ninth, nineteen oh six.",
    date: /\b(?:1906-12-09|(?:Dec(?:ember)?\.?\s+(?:9(?:th)?|ninth)|(?:9(?:th)?|ninth)\s+(?:of\s+)?Dec(?:ember)?\.?)[,\s]+(?:1906|nineteen (?:oh|zero) six))\b/i,
  },
} as const;
type Scenario = keyof typeof fixtures;
type Resume = [noteId: string, recordingId: string, runId: string, baselineDigest: string];
type Session = { user: { id: string }; workspace: { id: string } };

function procedures(page: Page, origin: string, workspaceId: string) {
  return async function rpc<T>(
    name: string,
    schema: z.ZodType<T>,
    fields: Record<string, unknown> = {},
    write = false,
  ) {
    const url = `${origin}${RPC_BASE_PATH}/${name}`;
    const input = { workspaceId, ...fields };
    const response = write
      ? await page.request.post(url, { data: input, headers: { origin }, maxRedirects: 0 })
      : await page.request.get(url, { params: { input: JSON.stringify(input) }, maxRedirects: 0 });
    try {
      assert.equal(response.status(), 200, `${name}: HTTP ${response.status()}`);
      return z.object({ result: z.object({ data: schema }) }).parse(await response.json()).result
        .data;
    } finally {
      await response.dispose();
    }
  };
}
type Rpc = ReturnType<typeof procedures>;

// Poll reads only. Provider failures and malformed/unauthorized reads are terminal.
async function until<T>(label: string, read: () => Promise<T | null>) {
  const end = Date.now() + 15 * 60_000;
  do {
    const result = await read();
    if (result !== null) return result;
    await delay(5000);
  } while (Date.now() < end);
  throw new Error(
    `Timed out waiting for ${label}; inspect the printed IDs before another capture.`,
  );
}

async function listPeople(rpc: Rpc) {
  const items: PersonListItem[] = [];
  let cursor: string | null = null;
  do {
    const page: z.infer<typeof personListSchema> = await rpc("people.list", personListSchema, {
      limit: 50,
      cursor: cursor ?? undefined,
    });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

async function prepareProfiles(rpc: Rpc, scenario: Scenario, preflight: boolean) {
  const { name, count } = fixtures[scenario];
  const matches = (people: PersonListItem[]) =>
    people.filter((p) => p.displayName.toLowerCase() === name.toLowerCase());
  const existing = matches(await listPeople(rpc));
  assert.ok(
    existing.length <= count && existing.every((p) => p.displayName === name),
    `Unexpected ${name} name collision; no profile will be renamed or deleted.`,
  );
  if (preflight) return existing.map((p) => p.id);
  for (let i = existing.length; i < count; i++) {
    await rpc(
      "people.save",
      personSchema,
      {
        command: {
          id: randomUUID(),
          commandId: randomUUID(),
          expectedRevision: 0,
          content: { displayName: name, description: "Staging recording acceptance profile." },
        },
      },
      true,
    );
  }
  const profiles = matches(await listPeople(rpc));
  assert.equal(profiles.length, count);
  assert.ok(profiles.every((p) => p.displayName === name));
  return profiles.map((p) => p.id);
}

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const historySchema = z.array(contactResearchHistoryEntrySchema);

// Compare revision-bearing authored records on every profile. Ignore only the
// target's expected new history entry (which can evict the last item of a bounded list).
async function profileSnapshot(rpc: Rpc, expectedNewHistoryOn?: string) {
  const rows = [];
  for (const person of await listPeople(rpc)) {
    const personId = person.id;
    const contact = await rpc("contacts.get", contactDetailsSchema, { personId });
    const history =
      personId === expectedNewHistoryOn
        ? null
        : await rpc("research.contactHistory", historySchema, { personId });
    rows.push({ personId, authored: digest([person, contact]), history: digest(history) });
  }
  return rows;
}

async function withMicrophone<T>(
  scenario: Scenario,
  check: (browser: Browser, seconds: number) => Promise<T>,
) {
  const dir = await mkdtemp(join(tmpdir(), "voidnote-recording-"));
  try {
    const wav = join(dir, "microphone.wav");
    const aiff = join(dir, "speech.aiff");
    execFileSync("say", ["-v", "Samantha", "-r", "145", "-o", aiff, fixtures[scenario].speech]);
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-i",
      aiff,
      "-af",
      "adelay=1000,apad=pad_dur=1",
      "-ar",
      "48000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      wav,
    ]);
    const seconds = Number(
      execFileSync(
        "ffprobe",
        ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", wav],
        { encoding: "utf8" },
      ),
    );
    assert.ok(seconds > 4 && seconds < 30, "Unexpected fixture duration.");
    const browser = await chromium.launch({
      channel: "chrome",
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        `--use-file-for-fake-audio-capture=${wav}%noloop`,
      ],
    });
    try {
      return await check(browser, seconds);
    } finally {
      await browser.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function capture(
  page: Page,
  origin: string,
  workspaceId: string,
  noteId: string,
  scenario: Scenario,
) {
  return withMicrophone(scenario, async (browser, seconds) => {
    const context = await browser.newContext({
      storageState: { cookies: await page.context().cookies(origin), origins: [] },
      serviceWorkers: "block",
    });
    await context.grantPermissions(["microphone"], { origin });
    const forbidden = await blockJobRequests(context);
    const recorder = await context.newPage();
    await recorder.goto(`${origin}/notes/${noteId}`);
    const button = (name: string) => recorder.getByRole("button", { name, exact: true });
    await button("Record").click();
    await button("Stop recording").waitFor();
    await delay(Math.ceil(seconds * 1000));
    const root = `/api/workspaces/${workspaceId}/notes/${noteId}/recordings/`;
    const [ack] = await Promise.all([
      recorder.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          const path = url.pathname;
          const method = response.request().method();
          return (
            url.origin === origin &&
            path.startsWith(root) &&
            ((method === "PUT" && path.endsWith("/audio")) ||
              (method === "POST" && path.endsWith("/upload")))
          );
        },
        { timeout: 90_000 },
      ),
      button("Stop recording").click(),
    ]);
    assert.equal(ack.status(), 200);
    const runId = z.uuid().parse(await ack.headerValue(PROCESSING_RUN_HEADER));
    const recording = recordingSchema.parse(await ack.json());
    await context.close();
    assert.deepEqual(forbidden, [], "Unexpected client-side job request.");
    assert.equal(recording.workspaceId, workspaceId);
    assert.equal(recording.noteId, noteId);
    assert.equal(recording.status, "ready");
    console.log(
      JSON.stringify({
        checkpoint: "capture-disconnected",
        scenario,
        noteId,
        recordingId: recording.id,
        runId,
        sha256: recording.sha256,
      }),
    );
    return { runId, recordingId: recording.id };
  });
}

async function blockJobRequests(context: BrowserContext) {
  const attempts: string[] = [];
  await context.route(
    /\/api\/(?:processing\.(?:start|retry)|summaries\.request|research(?:Runs)?\.(?:request|retry)|assistant\.send)(?:[?,/]|$)/,
    async (route) => {
      attempts.push(new URL(route.request().url()).pathname);
      await route.abort();
    },
  );
  return attempts;
}

// Preflight captures only into local Chrome memory. No staging note, upload or
// provider is involved. Check signal level, since a silent WAV also encodes bytes.
async function checkMicrophone(scenario: Scenario) {
  await withMicrophone(scenario, async (browser) => {
    const page = await browser.newPage();
    await page.route("http://localhost/fixture", (route) =>
      route.fulfill({ contentType: "text/html", body: "<button>Check microphone</button>" }),
    );
    await page.goto("http://localhost/fixture");
    await page.getByRole("button").click();
    const peak = await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const context = new AudioContext();
      await context.resume();
      const analyser = context.createAnalyser();
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      let peak = 0;
      for (let i = 0; i < 60 && peak < 0.02; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        analyser.getFloatTimeDomainData(samples);
        peak = Math.max(peak, ...samples);
      }
      stream.getTracks().forEach((track) => track.stop());
      await context.close();
      return peak;
    });
    assert.ok(peak >= 0.02, "No audible microphone signal in Chrome.");
  });
}

function hasFact(text: string, scenario: Scenario) {
  return fixtures[scenario].date.test(text);
}

async function startScenario(
  page: Page,
  rpc: Rpc,
  origin: string,
  workspaceId: string,
  scenario: Scenario,
  targetId?: string,
): Promise<Resume> {
  const baseline = digest(await profileSnapshot(rpc, targetId));
  const noteId = randomUUID();
  await rpc(
    "notes.save",
    noteSchema,
    {
      command: {
        id: noteId,
        commandId: randomUUID(),
        expectedRevision: 0,
        content: {
          title: `Staging recording · ${scenario} · ${new Date().toISOString()}`,
          transcript: "",
        },
      },
    },
    true,
  );
  console.log(JSON.stringify({ checkpoint: "recording-note-created", scenario, noteId }));
  const { recordingId, runId } = await capture(page, origin, workspaceId, noteId, scenario);
  const receipt: Resume = [noteId, recordingId, runId, baseline];
  console.log(
    JSON.stringify({
      resumeCommand: `bun scripts/run-staging-acceptance.ts --recording-research ${scenario} --resume-recording ${receipt.join(":")}`,
    }),
  );
  return receipt;
}

async function checkScenario(
  page: Page,
  session: Session,
  scenario: Scenario,
  preflight: boolean,
  resume?: Resume,
) {
  const origin = new URL(page.url()).origin;
  const workspaceId = session.workspace.id;
  const rpc = procedures(page, origin, workspaceId);
  const fixture = fixtures[scenario];
  const personIds = await prepareProfiles(rpc, scenario, preflight || !!resume);
  if (preflight) {
    await checkMicrophone(scenario);
    console.log(
      JSON.stringify({
        checkpoint: "authenticated-recording-preflight",
        scenario,
        workspaceId,
        userId: session.user.id,
        personIds,
        missingProfiles: fixture.count - personIds.length,
        chromeMicrophone: "audible",
      }),
    );
    return;
  }
  assert.equal(personIds.length, fixture.count, "Expected fixture profiles no longer match.");
  const targetId = scenario === "unique" ? personIds[0] : undefined;
  // The observer performs only authenticated reads while capture Chrome is closed.
  const [noteId, recordingId, runId, before] =
    resume ?? (await startScenario(page, rpc, origin, workspaceId, scenario, targetId));
  await until(`transcription ${runId}`, async () => {
    const result = await rpc("recordings.overview", recordingOverviewSchema, { noteId });
    assert.deepEqual(
      result.runs.map((run) => run.id),
      [runId],
    );
    const run = result.runs[0]!;
    assert.equal(run.recordingId, recordingId);
    assert.ok(
      !["blocked", "failed", "submission_unknown"].includes(run.status),
      `Transcription ${run.id}: ${run.status}`,
    );
    return run.status === "succeeded" ? run : null;
  });
  const transcript = await rpc("transcripts.page", correctedTranscriptPageSchema, {
    noteId,
    runId,
  });
  const text = transcript.items.map((turn) => turn.originalText).join(" ");
  assert.ok(
    text.toLowerCase().includes(fixture.name.toLowerCase()) && hasFact(text, scenario),
    `Original provider transcript did not match ${scenario} speech.`,
  );
  const jobId = await until(`automatic Summary for ${noteId}`, async () => {
    const result = await rpc("summaries.overview", summaryOverviewSchema, { noteId });
    assert.ok(
      !result.latestJob || ["queued", "running", "succeeded"].includes(result.latestJob.status),
      `Automatic Summary: ${result.latestJob?.status}`,
    );
    return result.latestSummaryJobId;
  });
  const result = await rpc(
    "summaries.result",
    z.object({ summary: savedSummarySchema, freshness: z.literal("current") }),
    { jobId },
  );
  const { id: summaryId, snapshotId, source } = result.summary;
  assert.equal(source.noteId, noteId);
  assert.equal(source.runId, runId);
  assert.equal(source.recordingId, recordingId);
  const evidence = await rpc("summaries.evidence", summaryEvidenceSchema, { jobId });
  assert.deepEqual(evidence.source, source);
  assert.equal(evidence.snapshotId, snapshotId);
  const status = await until(`admission for ${summaryId}`, async () => {
    const result = await rpc("summaries.researchStatus", summaryResearchStatusSchema, {
      summaryId,
    });
    if (
      !result.targets.length ||
      result.targets.some((t) => t.kind === "assignment" && t.status === "pending")
    )
      return null;
    return result;
  });
  const person = status.manifest?.people.find((p) => p.name === fixture.name);
  assert.ok(person, "Saved manifest did not retain the exact spoken full name.");
  const claim = status.manifest?.claims.find(
    (c) =>
      c.personKeys.includes(person.key) &&
      /\b(?:born|birth(?:day)?)\b/i.test(c.statement) &&
      hasFact(c.statement, scenario),
  );
  assert.ok(claim, "No date-of-birth claim for the spoken person.");
  for (const citation of [...person.citations, ...claim.citations]) {
    const passage = evidence.passages.find((p) => p.evidenceId === citation.evidenceId);
    assert.ok(passage && passage.text.includes(citation.quote));
    assert.ok(
      transcript.items.some(
        (turn) =>
          turn.id === passage.segmentId && turn.sourceUtteranceId === passage.sourceUtteranceId,
      ),
    );
  }
  const assignments = status.targets.filter((t) => t.kind === "assignment");
  let researchRunId: string | undefined;
  let finding: z.infer<typeof researchRunDetailSchema>["findings"][number] | undefined;
  if (targetId) {
    assert.equal(person.personId, targetId);
    assert.equal(assignments.length, 1);
    const assignment = assignments[0]!;
    assert.equal(assignment.status, "admitted");
    assert.ok(assignment.targetKeys.includes(claim.key));
    assert.deepEqual(assignment.personIds, [targetId]);
    researchRunId = z.uuid().parse(assignment.runId);
    console.log(
      JSON.stringify({
        checkpoint: "research-admitted",
        scenario,
        noteId,
        summaryId,
        snapshotId,
        researchRunId,
      }),
    );
    const run = await until(`research ${researchRunId}`, async () => {
      const run = await rpc("researchRuns.get", researchRunDetailSchema, { runId: researchRunId });
      assert.ok(!["failed", "cancelled"].includes(run.status), `Research ${run.id}: ${run.status}`);
      return run.status === "completed" ? run : null;
    });
    assert.equal(run.noteId, noteId);
    assert.equal(run.personId, targetId);
    assert.deepEqual(run.summaryOrigin, {
      summaryId,
      snapshotId,
      targetKeys: assignment.targetKeys,
    });
    const question = run.factRequests.find((q) => q.key === claim.key);
    finding = run.report?.findings.find(
      (f) =>
        f.questionId === question?.questionId &&
        f.outcome === "supported" &&
        f.classification === "direct-evidence" &&
        f.statement &&
        hasFact(f.statement, scenario),
    );
    assert.ok(
      finding?.statement &&
        finding.citations.some(
          (c) => new URL(c.url).protocol === "https:" && hasFact(c.excerpt, scenario),
        ),
      "Expected a directly supported finding with a quoted birth date.",
    );
    const published = finding;
    const history = await rpc("research.contactHistory", historySchema, { personId: targetId });
    assert.ok(
      history.some(
        (entry) =>
          entry.kind === "run" &&
          entry.run.id === run.id &&
          entry.run.report?.findings.some(
            (f) => f.id === published.id && f.statement === published.statement,
          ),
      ),
    );
  } else {
    assert.equal(person.personId, null);
    assert.deepEqual(assignments, []);
    for (const [kind, key] of [
      ["person", person.key],
      ["claim", claim.key],
    ] as const) {
      const row = status.targets.find((t) => t.kind === kind && t.targetKeys.includes(key));
      assert.ok(row?.reason && row.status === "unresolved");
      assert.deepEqual(row.personIds, []);
      assert.equal(row.runId, null);
    }
  }
  const runs = await rpc("researchRuns.list", z.array(researchRunDetailSchema), {
    noteId,
    status: "all",
    limit: 20,
  });
  assert.deepEqual(
    runs.map((r) => r.id),
    researchRunId ? [researchRunId] : [],
  );
  const activity = await until(`activity for ${noteId}`, async () => {
    const items = [];
    let cursor: string | null = null;
    do {
      const result: z.infer<typeof activityPageSchema> = await rpc(
        "activity.list",
        activityPageSchema,
        {
          limit: 50,
          before: cursor ?? undefined,
        },
      );
      items.push(...result.items.filter((i) => i.noteId === noteId));
      cursor = result.nextCursor;
    } while (cursor);
    return items.some((i) => i.type === "transcript.ready" && i.runId === runId) &&
      items.some((i) => i.type === "summary.published" && i.id === summaryId) &&
      (!researchRunId ||
        items.some(
          (i) =>
            i.type === "research.completed" && i.runId === researchRunId && i.personId === targetId,
        ))
      ? items
      : null;
  });
  await page.goto(`${origin}/notes/${noteId}`);
  await page.reload();
  const transcriptUi = page.getByRole("region", { name: "Transcript", exact: true });
  await transcriptUi.getByText(fixture.name, { exact: false }).first().waitFor();
  assert.ok(
    hasFact(await transcriptUi.innerText(), scenario),
    "Reloaded transcript lost the spoken fact.",
  );
  await page.getByRole("tab", { name: "Summary", exact: true }).click();
  const summary = page.getByRole("tabpanel");
  await summary.getByRole("heading", { name: "At a glance" }).waitFor();
  const citation = result.summary.analysis.quickSummary[0]!.citations[0]!;
  const passage = evidence.passages.find((p) => p.evidenceId === citation.evidenceId);
  assert.ok(passage && passage.text.includes(citation.quote));
  await page.getByTestId("persistent-audio").evaluate((element) => {
    const audio = element as HTMLAudioElement;
    audio.addEventListener(
      "playing",
      () => {
        audio.dataset.citationStart = String(audio.currentTime);
      },
      { once: true },
    );
  });
  await summary
    .getByRole("button", { name: `Play source: ${citation.quote}`, exact: true })
    .first()
    .click();
  const audioPath = `/api/workspaces/${workspaceId}/notes/${noteId}/recordings/${recordingId}/audio`;
  await page.waitForFunction(
    ({ audioPath, start }) => {
      const audio = document.querySelector<HTMLAudioElement>('[data-testid="persistent-audio"]');
      return (
        audio &&
        !audio.paused &&
        !audio.error &&
        new URL(audio.currentSrc).pathname === audioPath &&
        Math.abs(Number(audio.dataset.citationStart) - start) < 0.75 &&
        audio.currentTime > Number(audio.dataset.citationStart) + 0.1
      );
    },
    { audioPath, start: passage.startSeconds },
    { timeout: 20_000 },
  );
  assert.deepEqual(
    await rpc("summaries.researchStatus", summaryResearchStatusSchema, { summaryId }),
    status,
  );
  const researchUi = summary.getByRole("region", { name: "Mentioned people and research" });
  if (targetId && finding?.statement) {
    const profileLink = researchUi.getByRole("link", { name: fixture.name, exact: true });
    assert.equal(await profileLink.getAttribute("href"), `/profiles/${targetId}`);
    await profileLink.click();
    await page.waitForURL(`${origin}/profiles/${targetId}`);
    await page.reload();
    const runPanel = page
      .locator("details")
      .filter({ has: page.locator(`a[href="/research/${researchRunId}"]`) });
    const article = runPanel
      .getByRole("article")
      .filter({ has: page.getByText(finding.statement, { exact: true }) })
      .first();
    await article.waitFor();
    for (const citation of finding.citations) {
      const item = article.getByRole("listitem").filter({ hasText: citation.excerpt }).first();
      const link = item.getByRole("link", { name: citation.url, exact: true });
      await link.waitFor();
      await item.locator("blockquote").waitFor();
      assert.equal(await link.getAttribute("href"), new URL(citation.url).href);
    }
  } else {
    const unresolved = researchUi.getByRole("listitem").filter({ hasText: claim.statement });
    await unresolved.getByText("Identity unresolved", { exact: true }).first().waitFor();
    assert.equal(
      await researchUi.getByRole("link", { name: fixture.name, exact: true }).count(),
      0,
    );
  }
  assert.equal(
    digest(await profileSnapshot(rpc, targetId)),
    before,
    "Profile revisions, authored content, or unrelated profile research changed.",
  );
  const sourceIds = [
    recordingId,
    runId,
    snapshotId,
    ...evidence.passages.flatMap((p) => [p.evidenceId, p.segmentId, p.sourceUtteranceId]),
  ];
  const readMemory = () => persistedSourceMemories(session, noteId, summaryId, sourceIds);
  let memoryId: string | undefined;
  if (targetId && finding) {
    memoryId = await until(`persisted memory for finding ${finding.id}`, () => {
      const rows = readMemory();
      assert.ok(
        rows.every((row) => row.subject_id === targetId),
        "Source memory appeared on an unrelated subject.",
      );
      return Promise.resolve(
        rows.find((row) => row.supported_finding_id === finding.id)?.id ?? null,
      );
    });
  } else {
    assert.deepEqual(readMemory(), [], "Unresolved source produced memory.");
  }
  console.log(
    JSON.stringify({
      result: "recording-research-checked",
      inspection: resume ? "saved-upload-checkpoint" : "fresh-capture",
      scenario,
      personIds,
      noteId,
      recordingId,
      runId,
      jobId,
      summaryId,
      snapshotId,
      targetKey: claim.key,
      evidenceId: passage.evidenceId,
      researchRunId,
      findingId: finding?.id,
      sourceIds: finding?.citations.map((c) => c.sourceId),
      memoryId,
      memoryEvidence: "read-only persistence check",
      activityIds: activity.map((i) => i.id),
      unresolved: !targetId,
    }),
  );
}

export async function checkRecordingResearch(
  page: Page,
  session: Session,
  mode: Scenario | "both",
  preflight: boolean,
  resume?: Resume,
) {
  const scenarios: Scenario[] = mode === "both" ? ["duplicate", "unique"] : [mode];
  const attempts = await blockJobRequests(page.context());
  // Exercise the same read-only SQL contract before any staging writes or paid work.
  assert.deepEqual(persistedSourceMemories(session, randomUUID(), randomUUID(), []), []);
  for (const scenario of scenarios) {
    await checkScenario(page, session, scenario, preflight, resume);
    await page.goto(new URL("/api/session", page.url()).href);
  }
  assert.deepEqual(attempts, [], "Unexpected job request from the observer.");
}
