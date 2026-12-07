import type { Page, Route } from "@playwright/test";
import { z } from "zod";

import { contactDetailsSchema } from "../../src/contracts/contacts";
import { contactResearchHistoryEntrySchema } from "../../src/contracts/research/contact-history";
import {
  requestResearchRunSchema,
  researchRunDetailSchema,
  type RequestResearchRun,
  type ResearchRunDetail,
} from "../../src/contracts/research/runs";
import {
  requestResearchSchema,
  researchBatchSchema,
  researchScopeSchema,
  retryResearchSchema,
  type RequestResearch,
  type ResearchBatch,
  type ResearchStatus,
} from "../../src/contracts/research";
import { expect, test, timestamp, workspaceId, type WorkspaceFixture } from "./workspace-fixture";

const sourceUrl = "https://example.test/team/alex";
const additionalUrl = "https://example.test/speakers/alex";
const question = "What is Alex's current role?";
const answer = "Alex is the engineering director.";
const excerpt = "Alex Rivera is our engineering director.";
const scopeSchema = z.object({ workspaceId: z.uuid() }).strict();
const personScopeSchema = scopeSchema.extend({ personId: z.uuid().optional() });
const availabilitySchema = z
  .object({ enabled: z.boolean(), reason: z.string().nullable() })
  .strict();

type Retry = z.infer<typeof retryResearchSchema>;
type BatchScope = z.infer<typeof researchScopeSchema>;

/** Browser/query recovery evidence only: every research/contact RPC is local,
 * all DTOs are schema-checked, and no source site or model is contacted. */
async function researchFixture(page: Page, workspace: WorkspaceFixture) {
  const person = workspace.seedPerson({ displayName: "Alex Rivera", revision: 4 });
  const contact = contactDetailsSchema.parse({
    personId: person.id,
    organization: "Example",
    role: "",
    links: [{ label: "Team profile", url: sourceUrl }],
    revision: 2,
    updatedAt: timestamp,
  });
  const state = {
    runs: [] as ResearchRunDetail[],
    runRequests: [] as RequestResearchRun[],
    runCancellations: [] as { workspaceId: string; runId: string }[],
    batches: [] as ResearchBatch[],
    requests: [] as RequestResearch[],
    cancellations: [] as BatchScope[],
    retries: [] as Retry[],
    loseRequestResponse: false,
    loseCancellationResponse: false,
    loseRetryResponse: false,
  };
  const requestReceipts = new Map<string, { input: RequestResearch; batchId: string }>();
  const retryReceipts = new Map<string, Retry>();
  const batchById = (id: string) => {
    const batch = state.batches.find((entry) => entry.id === id);
    if (!batch) throw new Error(`Unknown fixture research batch: ${id}`);
    return batch;
  };
  const latest = () => {
    const batch = state.batches.at(-1);
    if (!batch) throw new Error("The fixture has no accepted research request.");
    return batch;
  };
  const setStatus = (batch: ResearchBatch, status: ResearchStatus) => {
    const item = batch.items[0]!;
    batch.status = status;
    item.status = status;
    item.updatedAt = "2026-11-13T12:01:00.000Z";
    item.retryable = status === "failed";
    item.error =
      status === "failed" ? "Source retrieval failed before inference. You can retry." : null;
  };
  const fulfillBatch = (route: Route, batch: ResearchBatch) =>
    route.fulfill({ json: { result: { data: researchBatchSchema.parse(batch) } } });
  const latestRun = () => {
    const run = state.runs.at(-1);
    if (!run) throw new Error("No accepted run.");
    return run;
  };
  const setRunStatus = (run: ResearchRunDetail, status: "failed" | "cancelled") => {
    run.status = status;
    run.error =
      status === "failed" ? "Source retrieval failed before inference. You can retry." : null;
  };
  await page.route("**/api/researchRuns.*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const raw: unknown =
      request.method() === "GET"
        ? JSON.parse(url.searchParams.get("input") ?? "{}")
        : request.postDataJSON();
    if (url.pathname === "/api/researchRuns.availability") {
      expect(scopeSchema.parse(raw)).toEqual({ workspaceId });
      return route.fulfill({ json: { result: { data: { enabled: true, reason: null } } } });
    }
    if (url.pathname === "/api/researchRuns.request") {
      const input = requestResearchRunSchema.parse(raw);
      expect(input.personId).toBe(person.id);
      expect(input.expectedProfileRevision).toBe(person.revision);
      expect(input.expectedContactRevision).toBe(contact.revision);
      const previous = state.runRequests.find((entry) => entry.commandId === input.commandId);
      if (previous) expect(input).toEqual(previous);
      state.runRequests.push(input);
      let run = state.runs.find((entry) => entry.id === input.commandId);
      if (!run) {
        run = researchRunDetailSchema.parse({
          id: input.commandId,
          workspaceId,
          personId: person.id,
          noteId: null,
          personRevision: person.revision,
          contactRevision: contact.revision,
          factRequests: input.factRequests?.map((fact) => ({
            ...fact,
            questionId: crypto.randomUUID(),
          })),
          question: input.question,
          subquestions: [],
          sourceUrls: input.sourceUrls,
          status: "queued",
          stage: "queued",
          report: null,
          quality: null,
          findings: [],
          gaps: [],
          error: null,
          createdAt: new Date(Date.parse(timestamp) + state.runs.length * 1000).toISOString(),
          updatedAt: timestamp,
        });
        state.runs.push(run);
      }
      if (state.loseRequestResponse) {
        state.loseRequestResponse = false;
        return route.abort("failed");
      }
      return route.fulfill({ json: { result: { data: researchRunDetailSchema.parse(run) } } });
    }
    if (url.pathname === "/api/researchRuns.cancel") {
      const input = scopeSchema.extend({ runId: z.uuid() }).parse(raw);
      state.runCancellations.push(input);
      const run = state.runs.find((entry) => entry.id === input.runId)!;
      setRunStatus(run, "cancelled");
      if (state.loseCancellationResponse) {
        state.loseCancellationResponse = false;
        return route.abort("failed");
      }
      return route.fulfill({ json: { result: { data: researchRunDetailSchema.parse(run) } } });
    }
    throw new Error(`Unexpected run procedure ${url.pathname}`);
  });

  await page.route("**/api/contacts.*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    expect(url.pathname).toBe("/api/contacts.get");
    expect(request.method()).toBe("GET");
    expect(url.searchParams.has("batch")).toBe(false);
    const input = scopeSchema
      .extend({ personId: z.uuid() })
      .parse(JSON.parse(url.searchParams.get("input") ?? "{}") as unknown);
    expect(input).toEqual({ workspaceId, personId: person.id });
    await route.fulfill({ json: { result: { data: contactDetailsSchema.parse(contact) } } });
  });

  await page.route("**/api/research.*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    expect(url.searchParams.has("batch")).toBe(false);
    const raw: unknown =
      request.method() === "GET"
        ? JSON.parse(url.searchParams.get("input") ?? "{}")
        : request.postDataJSON();
    // These are regular queryOptions, not infiniteQueryOptions. Like the strict
    // router inputs, the mocks reject direction/cursor and recovery-only fields.
    switch (url.pathname) {
      case "/api/research.contactHistory": {
        expect(personScopeSchema.parse(raw)).toEqual({ workspaceId, personId: person.id });
        const entries = [
          ...[...state.runs].reverse().map((run) => ({ kind: "run", run })),
          ...[...state.batches].reverse().map((batch) => ({
            kind: "batch",
            batchId: batch.id,
            createdAt: batch.createdAt,
            canCancel: true,
            item: batch.items[0],
          })),
        ];
        return route.fulfill({
          json: { result: { data: z.array(contactResearchHistoryEntrySchema).parse(entries) } },
        });
      }
      case "/api/research.availability": {
        expect(request.method()).toBe("GET");
        expect(scopeSchema.parse(raw)).toEqual({ workspaceId });
        return route.fulfill({
          json: { result: { data: availabilitySchema.parse({ enabled: true, reason: null }) } },
        });
      }
      case "/api/research.list": {
        expect(request.method()).toBe("GET");
        expect(personScopeSchema.parse(raw)).toEqual({ workspaceId, personId: person.id });
        return route.fulfill({
          json: {
            result: { data: z.array(researchBatchSchema).parse([...state.batches].reverse()) },
          },
        });
      }
      case "/api/research.get": {
        expect(request.method()).toBe("GET");
        const input = researchScopeSchema.parse(raw);
        expect(input.workspaceId).toBe(workspaceId);
        return fulfillBatch(route, batchById(input.batchId));
      }
      case "/api/research.request": {
        expect(request.method()).toBe("POST");
        const input = requestResearchSchema.parse(raw);
        expect(input.workspaceId).toBe(workspaceId);
        expect(input.people).toHaveLength(1);
        const selected = input.people[0]!;
        expect(selected.personId).toBe(person.id);
        expect(selected.expectedProfileRevision).toBe(person.revision);
        expect(selected.expectedContactRevision).toBe(contact.revision);
        state.requests.push(input);
        const receipt = requestReceipts.get(input.requestId);
        let batch: ResearchBatch;
        if (receipt) {
          expect(input).toEqual(receipt.input);
          batch = batchById(receipt.batchId);
        } else {
          // The actual repository uses requestId as the batch ID.
          batch = researchBatchSchema.parse({
            id: input.requestId,
            workspaceId,
            status: "queued",
            createdAt: timestamp,
            items: [
              {
                personId: person.id,
                profileRevision: selected.expectedProfileRevision,
                contactRevision: selected.expectedContactRevision,
                displayName: person.displayName,
                generation: 1,
                status: "queued",
                requestedFacts: selected.requestedFacts,
                sourceUrls: selected.sourceUrls,
                findings: [],
                error: null,
                retryable: false,
                updatedAt: timestamp,
              },
            ],
          });
          requestReceipts.set(input.requestId, { input, batchId: batch.id });
          state.batches.push(batch);
        }
        if (state.loseRequestResponse) {
          state.loseRequestResponse = false;
          return route.abort("failed");
        }
        return fulfillBatch(route, batch);
      }
      case "/api/research.cancel": {
        expect(request.method()).toBe("POST");
        const input = researchScopeSchema.parse(raw);
        expect(input.workspaceId).toBe(workspaceId);
        state.cancellations.push(input);
        const batch = batchById(input.batchId);
        // As in the repository, cancelling retains completed findings.
        if (batch.status !== "completed") setStatus(batch, "cancelled");
        if (state.loseCancellationResponse) {
          state.loseCancellationResponse = false;
          return route.abort("failed");
        }
        return fulfillBatch(route, batch);
      }
      case "/api/research.retry": {
        expect(request.method()).toBe("POST");
        const input = retryResearchSchema.parse(raw);
        expect(input.workspaceId).toBe(workspaceId);
        expect(input.personId).toBe(person.id);
        state.retries.push(input);
        const batch = batchById(input.batchId);
        const receipt = retryReceipts.get(input.requestId);
        if (receipt) {
          // Exact replay is resolved before generation validation, as on the server.
          expect(input).toEqual(receipt);
        } else {
          const item = batch.items[0]!;
          expect(item.retryable).toBe(true);
          expect(item.generation).toBe(input.expectedGeneration);
          expect(item.status).toBe("failed");
          item.generation++;
          setStatus(batch, "queued");
          retryReceipts.set(input.requestId, input);
        }
        if (state.loseRetryResponse) {
          state.loseRetryResponse = false;
          return route.abort("failed");
        }
        return fulfillBatch(route, batch);
      }
      default:
        throw new Error(`Unexpected research procedure: ${url.pathname}`);
    }
  });

  const panel = page.getByRole("region", { name: "Contact research", exact: true });
  const editor = page.getByRole("dialog", { name: "New research", exact: true });
  const open = async () => {
    await page.goto(`/profiles/${person.id}`);
    await expect(panel).toBeVisible();
  };
  const openDraft = async () => {
    await panel.getByRole("button", { name: "New research", exact: true }).click();
    await expect(editor.getByRole("button", { name: "Use saved links" })).toBeEnabled();
  };
  const start = async () => {
    await openDraft();
    await editor.getByRole("textbox", { name: "Questions to check" }).fill(question);
    await editor.getByRole("button", { name: "Use saved links" }).click();
    await editor.getByRole("button", { name: "Start research", exact: true }).click();
    await expect(panel.getByText("Queued", { exact: true })).toBeVisible();
  };
  const finish = () => {
    if (state.runs.length) {
      const run = latestRun();
      run.status = "completed";
      run.stage = "finished";
      run.quality = "answered";
      run.findings = run.factRequests.map((fact) => ({
        id: crypto.randomUUID(),
        questionId: fact.questionId,
        question: fact.question,
        outcome: "supported",
        statement: answer,
        classification: "direct-evidence",
        explanation: "The supplied team profile explicitly identifies Alex's role.",
        citations: [
          {
            sourceId: crypto.randomUUID(),
            url: sourceUrl,
            excerpt,
            startOffset: 0,
            endOffset: excerpt.length,
            retrievedAt: "2026-11-13T12:00:30.000Z",
          },
        ],
      }));
      run.report = {
        version: "research-report-v1",
        answer: "Requested facts checked.",
        quality: "answered",
        findings: run.findings,
        gaps: [],
      };
      return;
    }
    const batch = latest();
    const item = batch.items[0]!;
    setStatus(batch, "completed");
    item.findings = item.requestedFacts.map((fact) => ({
      key: fact.key,
      question: fact.question,
      status: "supported",
      answer,
      explanation: "The supplied team profile explicitly identifies Alex's role.",
      citations: [
        {
          sourceId: "team-profile",
          url: sourceUrl,
          excerpt,
          retrievedAt: "2026-11-13T12:00:30.000Z",
          asOf: "2026-11-01T00:00:00.000Z",
        },
      ],
    }));
    researchBatchSchema.parse(batch);
  };
  const seedLegacy = () => {
    const input: RequestResearch = {
      workspaceId,
      requestId: crypto.randomUUID(),
      people: [
        {
          personId: person.id,
          expectedProfileRevision: person.revision,
          expectedContactRevision: contact.revision,
          requestedFacts: [{ key: "fact_1", question }],
          sourceUrls: [sourceUrl],
        },
      ],
    };
    state.requests.push(input);
    state.batches.push(
      researchBatchSchema.parse({
        id: input.requestId,
        workspaceId,
        createdAt: timestamp,
        status: "failed",
        items: [
          {
            ...input.people[0],
            profileRevision: person.revision,
            contactRevision: contact.revision,
            displayName: person.displayName,
            generation: 1,
            status: "failed",
            findings: [],
            error: "Source retrieval failed before inference. You can retry.",
            retryable: true,
            updatedAt: timestamp,
          },
        ],
      }),
    );
  };
  return {
    state,
    panel,
    editor,
    person,
    contact,
    open,
    openDraft,
    start,
    finish,
    latest,
    setStatus,
    latestRun,
    setRunStatus,
    seedLegacy,
  };
}

test("explicit contact research uses saved links and questions, then shows saved citations after reload", async ({
  page,
  workspace,
}) => {
  const f = await researchFixture(page, workspace);
  await f.open();
  await expect(f.panel.getByText("No research yet", { exact: true })).toBeVisible();
  expect(f.state.requests).toHaveLength(0);
  await f.openDraft();
  await f.editor.getByRole("textbox", { name: "Questions to check" }).fill(question);
  await expect(
    f.editor.getByRole("button", { name: "Start research", exact: true }),
  ).toBeDisabled();
  await f.editor.getByRole("textbox", { name: "Public source URLs" }).fill(additionalUrl);
  await f.editor.getByRole("button", { name: "Use saved links" }).click();
  await f.editor.getByRole("button", { name: "Use saved links" }).click();
  await expect(f.editor.getByRole("textbox", { name: "Public source URLs" })).toHaveValue(
    `${additionalUrl}\n${sourceUrl}`,
  );
  expect(f.state.requests).toHaveLength(0);
  await f.editor.getByRole("button", { name: "Start research", exact: true }).click();
  await expect(f.panel.getByText("Queued", { exact: true })).toBeVisible();
  await expect(f.panel.getByText(answer, { exact: true })).toBeHidden();
  await expect(f.panel.getByText("Complete", { exact: true })).toBeHidden();
  expect(f.state.runRequests[0]).toEqual({
    workspaceId,
    commandId: f.latestRun().id,
    question: "Check the requested professional facts about this contact.",
    personId: f.person.id,
    expectedProfileRevision: f.person.revision,
    expectedContactRevision: f.contact.revision,
    factRequests: [{ key: "fact_1", question }],
    sourceUrls: [additionalUrl, sourceUrl],
    subquestions: [],
    discoverSources: false,
  });
  f.finish();
  await expect(f.panel.getByText("Completed", { exact: true })).toBeVisible();
  await expect(f.panel.getByText(answer, { exact: true })).toBeVisible();
  await f.panel.getByText("Sources (1)", { exact: true }).click();
  await expect(f.panel.getByText(`“${excerpt}”`, { exact: true })).toBeVisible();
  const citation = f.panel.getByRole("link", { name: sourceUrl, exact: true });
  await expect(citation).toHaveAttribute("href", sourceUrl);
  await expect(citation).toHaveAttribute("target", "_blank");
  await expect(citation).toHaveAttribute("rel", "noreferrer");
  await expect(f.panel.locator("time[datetime='2026-11-13T12:00:30.000Z']")).toBeVisible();
  await f.open();
  await expect(f.panel.getByText(answer, { exact: true })).toBeVisible();
  await test.info().attach("profile research desktop", {
    body: await page.screenshot({ animations: "disabled" }),
    contentType: "image/png",
  });
  await f.panel.getByText("Sources (1)", { exact: true }).click();
  await expect(f.panel.getByText(`“${excerpt}”`, { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await f.openDraft();
  await expect(f.editor).toBeInViewport({ ratio: 1 });
  await expect(f.editor).toHaveCSS("animation-name", "none");
  expect((await f.editor.boundingBox())!.width).toBe(390);
  await test.info().attach("new research mobile", {
    body: await page.screenshot({ animations: "disabled" }),
    contentType: "image/png",
  });
  await page.keyboard.press("Escape");
  await expect(f.panel.getByRole("button", { name: "New research", exact: true })).toBeFocused();
  expect(f.state.runRequests).toHaveLength(1);
  expect(f.state.retries).toHaveLength(0);
  expect(f.state.cancellations).toHaveLength(0);
  expect(workspace.mutations).toHaveLength(0);
});

test("lost research acceptance replays the same payload after reload and preserves newer input", async ({
  page,
  workspace,
}) => {
  const f = await researchFixture(page, workspace);
  f.state.loseRequestResponse = true;
  await f.open();
  await f.openDraft();
  await f.editor.getByRole("textbox", { name: "Questions to check" }).fill(question);
  await f.editor.getByRole("button", { name: "Use saved links" }).click();
  // Local persistence can render the recovery control before the first dispatch.
  // Observe the failed POST itself before capturing the accepted command.
  const lostResponse = page.waitForEvent(
    "requestfailed",
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/researchRuns.request",
  );
  await f.editor.getByRole("button", { name: "Start research", exact: true }).click();
  await lostResponse;
  expect(f.state.runRequests).toHaveLength(1);
  await expect(
    f.panel.getByRole("button", { name: "Retry saved request", exact: true }),
  ).toBeVisible();
  const original = f.state.runRequests[0]!;
  await f.openDraft();
  await f.editor
    .getByRole("textbox", { name: "Questions to check" })
    .fill("What conference will Alex speak at?");
  await f.editor.getByRole("textbox", { name: "Public source URLs" }).fill(additionalUrl);
  expect(f.state.runRequests).toHaveLength(1);
  await f.open();
  await expect.poll(() => f.state.runRequests.length).toBe(2);
  expect(f.state.runRequests[1]).toEqual(original);
  expect(f.state.runs).toHaveLength(1);
  expect(f.latestRun().factRequests[0]?.key).toBe("fact_1");
  await expect(
    f.panel.getByRole("button", { name: "Retry saved request", exact: true }),
  ).toBeHidden();
  await expect(f.panel.getByRole("button", { name: "Stop research", exact: true })).toBeEnabled();
  await f.openDraft();
  await expect(f.editor.getByRole("textbox", { name: "Questions to check" })).toHaveValue(
    "What conference will Alex speak at?",
  );
  await expect(f.editor.getByRole("textbox", { name: "Public source URLs" })).toHaveValue(
    additionalUrl,
  );
});

test("an uncertain Stop is recovered after reload without restarting cancelled research", async ({
  page,
  workspace,
}) => {
  const f = await researchFixture(page, workspace);
  await f.open();
  await f.start();
  f.state.loseCancellationResponse = true;
  const lostResponse = page.waitForEvent(
    "requestfailed",
    (request) =>
      request.method() === "POST" && new URL(request.url()).pathname === "/api/researchRuns.cancel",
  );
  await f.panel.getByRole("button", { name: "Stop research", exact: true }).click();
  await lostResponse;
  expect(f.state.runCancellations).toHaveLength(1);
  await expect(
    f.panel.getByRole("button", { name: "Retry saved request", exact: true }),
  ).toBeVisible();
  expect(f.latestRun().status).toBe("cancelled");
  await f.openDraft();
  await f.editor
    .getByRole("textbox", { name: "Questions to check" })
    .fill("Keep this next research question.");
  await f.open();
  await expect.poll(() => f.state.runCancellations.length).toBe(2);
  expect(f.state.runCancellations).toEqual([
    { workspaceId, runId: f.latestRun().id },
    { workspaceId, runId: f.latestRun().id },
  ]);
  await expect(f.panel.getByText("Stopped", { exact: true })).toBeVisible();
  await expect(
    f.panel.getByRole("button", { name: "Retry saved request", exact: true }),
  ).toBeHidden();
  await expect(f.panel.getByRole("button", { name: "Stop research", exact: true })).toBeHidden();
  await expect(f.panel.getByRole("button", { name: "Retry research", exact: true })).toBeHidden();
  await f.openDraft();
  await expect(f.editor.getByRole("textbox", { name: "Questions to check" })).toHaveValue(
    "Keep this next research question.",
  );
  await f.open();
  await expect(f.panel.getByText("Stopped", { exact: true })).toBeVisible();
  expect(f.state.runRequests).toHaveLength(1);
  expect(f.state.retries).toHaveLength(0);
  expect(f.state.runCancellations).toHaveLength(2);
});

test("failed research retries its original generation exactly after a lost retry response", async ({
  page,
  workspace,
}) => {
  const f = await researchFixture(page, workspace);
  f.seedLegacy();
  await f.open();
  await expect(f.panel.getByText("Failed", { exact: true })).toBeVisible();
  await expect(
    f.panel.getByText("Source retrieval failed before inference. You can retry.", { exact: true }),
  ).toBeVisible();
  await expect(f.panel.getByRole("button", { name: "Retry research", exact: true })).toBeEnabled();
  f.state.loseRetryResponse = true;
  const lostResponse = page.waitForEvent(
    "requestfailed",
    (request) =>
      request.method() === "POST" && new URL(request.url()).pathname === "/api/research.retry",
  );
  await f.panel.getByRole("button", { name: "Retry research", exact: true }).click();
  await lostResponse;
  expect(f.state.retries).toHaveLength(1);
  await expect(
    f.panel.getByRole("button", { name: "Retry saved request", exact: true }),
  ).toBeVisible();
  const retry = f.state.retries[0]!;
  expect(retry).toEqual({
    workspaceId,
    batchId: f.latest().id,
    personId: f.person.id,
    expectedGeneration: 1,
    requestId: retry.requestId,
  });
  expect(retry.requestId).not.toBe(f.state.requests[0]!.requestId);
  await f.openDraft();
  await f.editor
    .getByRole("textbox", { name: "Questions to check" })
    .fill("Do not replace this newer draft.");
  await f.open();
  await expect.poll(() => f.state.retries.length).toBe(2);
  expect(f.state.retries[1]).toEqual(retry);
  expect(f.latest().items[0]?.generation).toBe(2);
  expect(f.latest().items[0]?.requestedFacts).toEqual([{ key: "fact_1", question }]);
  expect(f.latest().items[0]?.sourceUrls).toEqual([sourceUrl]);
  await expect(
    f.panel.getByRole("button", { name: "Retry saved request", exact: true }),
  ).toBeHidden();
  await f.openDraft();
  await expect(f.editor.getByRole("textbox", { name: "Questions to check" })).toHaveValue(
    "Do not replace this newer draft.",
  );
  await page.keyboard.press("Escape");
  f.finish();
  await expect(f.panel.getByText("Complete", { exact: true })).toBeVisible();
  await expect(f.panel.getByText(answer, { exact: true })).toBeVisible();
  expect(f.state.requests).toHaveLength(1);
  expect(f.state.batches).toHaveLength(1);
});

test("latest saved findings remain the default while a newer attempt fails", async ({
  page,
  workspace,
}) => {
  const f = await researchFixture(page, workspace);
  await f.open();
  await f.start();
  f.finish();
  await expect(f.panel.getByText(answer, { exact: true })).toBeVisible();

  await f.openDraft();
  await f.editor
    .getByRole("textbox", { name: "Questions to check" })
    .fill("What is Alex working on?");
  await f.editor.getByRole("button", { name: "Use saved links" }).click();
  await f.editor.getByRole("button", { name: "Start research", exact: true }).click();
  await expect(f.panel.getByText("Queued", { exact: true })).toBeVisible();
  f.setRunStatus(f.latestRun(), "failed");

  await expect(
    f.panel.getByText("Source retrieval failed before inference. You can retry.", { exact: true }),
  ).toBeVisible();
  await expect(f.panel.getByText(answer, { exact: true })).toBeVisible();
  const resultOrder = await f.panel
    .locator('[aria-label="Research result"], [aria-label="Latest research attempt"]')
    .evaluateAll((sections) => sections.map((section) => section.getAttribute("aria-label")));
  expect(resultOrder).toEqual(["Research result", "Latest research attempt"]);
  await expect(
    f.panel.getByRole("button", { name: "Start a new attempt", exact: true }),
  ).toBeEnabled();
  await expect(f.panel.getByText("Failed", { exact: true })).toBeVisible();
  await expect(
    f.panel.getByText("Source retrieval failed before inference. You can retry.", { exact: true }),
  ).toBeVisible();
});

test("legacy saved findings lead newer failed V3 research without hiding the attempt", async ({
  page,
  workspace,
}) => {
  const f = await researchFixture(page, workspace);
  f.seedLegacy();
  f.finish();
  await f.open();
  await expect(f.panel.getByText(answer, { exact: true })).toBeVisible();

  await f.openDraft();
  await f.editor
    .getByRole("textbox", { name: "Questions to check" })
    .fill("What is Alex working on?");
  await f.editor.getByRole("button", { name: "Use saved links" }).click();
  await f.editor.getByRole("button", { name: "Start research", exact: true }).click();
  await expect(f.panel.getByText("Queued", { exact: true })).toBeVisible();
  f.setRunStatus(f.latestRun(), "failed");

  await expect(f.panel.getByText(answer, { exact: true })).toBeVisible();
  await expect(f.panel.getByRole("region", { name: "Latest research attempt" })).toContainText(
    "Failed",
  );
  const renderedOrder = await f.panel
    .locator('h3, [aria-label="Latest research attempt"]')
    .evaluateAll((elements) =>
      elements
        .map((element) =>
          element.matches('[aria-label="Latest research attempt"]')
            ? "latest-attempt"
            : element.textContent?.trim(),
        )
        .filter((entry) => entry === "Saved research" || entry === "latest-attempt"),
    );
  expect(renderedOrder).toEqual(["Saved research", "latest-attempt"]);
  await f.panel.getByText("Sources (1)", { exact: true }).click();
  await expect(f.panel.locator("blockquote")).toHaveText(excerpt);
  await expect(f.panel.locator("blockquote")).toBeVisible();
  const inputs = f.panel.getByText("Original questions and sources", { exact: true });
  await expect(inputs).toHaveCount(2);
  for (const disclosure of await inputs.all()) {
    await expect(disclosure).toBeVisible();
  }
});

test("eight requested facts use a run while historical batch findings remain visible", async ({
  page,
  workspace,
}) => {
  const f = await researchFixture(page, workspace);
  f.seedLegacy();
  f.finish();
  await f.open();
  await expect(f.panel.getByText(answer, { exact: true })).toBeVisible();
  const questions = Array.from(
    { length: 8 },
    (_, index) => `What supports professional fact ${index + 1}?`,
  );
  await f.openDraft();
  await f.editor.getByRole("textbox", { name: "Questions to check" }).fill(questions.join("\n"));
  await f.editor.getByRole("button", { name: "Use saved links" }).click();
  await f.editor.getByRole("button", { name: "Start research", exact: true }).click();
  await expect(f.panel.getByText("Queued", { exact: true })).toBeVisible();
  expect(f.state.runRequests[0]?.factRequests?.map((fact) => fact.question)).toEqual(questions);
  expect(f.latestRun().factRequests).toHaveLength(8);
  await expect(f.panel.getByText(answer, { exact: true })).toBeVisible();
  f.setRunStatus(f.latestRun(), "failed");
  await expect(f.panel.getByText("Failed", { exact: true })).toBeVisible();
  await f.panel.getByRole("button", { name: "Start a new attempt", exact: true }).click();
  await expect.poll(() => f.state.runRequests.length).toBe(2);
  expect(f.state.runRequests[1]?.commandId).not.toBe(f.state.runRequests[0]?.commandId);
  expect(f.state.runRequests[1]?.factRequests).toEqual(f.state.runRequests[0]?.factRequests);
  expect(f.state.retries).toHaveLength(0);
  await expect(f.panel.getByText(answer, { exact: true })).toBeVisible();
});
