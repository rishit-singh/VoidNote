import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { z } from "zod";

import { summaryAnalysisSchema } from "../../src/contracts/analysis";
import { summaryResearchTargetsSchema } from "../../src/contracts/analysis/research-targets";
import {
  interpretSummaryPublication,
  summaryModelOutputSchema,
  SummaryOutputValidationError,
} from "../../src/ai/summary/output";
import { summaryQualityFixtures } from "./fixtures/summary-quality";
import { projectSummaryEvidence } from "../../src/ai/summary/projection";
import { groupSummaryResearchTargets } from "../../src/db/research/summary-admission";

function interpretSummaryOutput(
  version: string,
  input: unknown,
  context: Parameters<typeof interpretSummaryPublication>[2],
) {
  return interpretSummaryPublication(version, input, context, 128_000).analysis;
}

function researchSubjectFixture() {
  const context = structuredClone(summaryQualityFixtures[0]!.context);
  const [george, lex] = context.people;
  george!.displayName = "George Hotz";
  lex!.displayName = "Lex Fridman";
  const original = context.passages[0]!;
  const lines = [
    "Comma builds devices.",
    "I founded the company in 2015.",
    "When did George Hotz build the original prototype?",
    "Elon told me, ‘I designed the prototype’.",
    "Comma also released the software.",
    "I built the first model.",
    "I shipped the second model in 2018.",
  ];
  context.passages = lines.map((text, sequence) => ({
    ...original,
    sequence,
    evidenceId: crypto.randomUUID(),
    segmentId: crypto.randomUUID(),
    sourceUtteranceId: crypto.randomUUID(),
    assignment:
      sequence === 5
        ? { kind: "unknown" }
        : {
            kind: "person",
            personId: sequence === 2 || sequence === 4 ? lex!.personId : george!.personId,
          },
    text,
  }));
  context.coverage.passageCount = lines.length;
  const entity = { entity: "Comma" };
  const input = {
    claims: [{ id: "c1", text: "Comma builds devices.", support: [1] }],
    quickSummary: ["c1"],
    detailedSummary: [],
    decisions: [],
    actionCandidates: [],
    keywords: [],
    keyMoments: [],
    uncertainties: [],
    researchTargets: {
      version: "summary-research-v2",
      coverage: "complete",
      gaps: [],
      people: [
        { key: "founder", self: 2 },
        { key: "guest", name: "George Hotz", personId: "p1", support: [3] },
        { key: "elon", name: "Elon", personId: "p99", support: [4] },
        { key: "unknown", self: 6 },
      ],
      claims: [
        { key: "devices", statement: lines[0], support: [1, 5], subjects: [entity] },
        {
          key: "founded",
          statement: "George founded Comma in 2015.",
          support: [2],
          subjects: [{ person: "founder" }, entity],
        },
        {
          key: "question",
          statement: "The interviewer attributed the original prototype to George Hotz.",
          support: [3],
          subjects: [{ person: "guest" }],
        },
        { key: "quote", statement: lines[3], support: [4], subjects: [{ person: "elon" }, entity] },
        { key: "unassigned", statement: lines[5], support: [6], subjects: [{ person: "unknown" }] },
        {
          key: "wrong_witness",
          statement: lines[4],
          support: [5],
          subjects: [{ person: "founder" }],
        },
        {
          key: "dangling_person",
          statement: lines[4],
          support: [5],
          subjects: [entity, { person: "missing" }],
        },
        { key: "missing_excerpt", statement: lines[3], support: [99], subjects: [entity] },
        {
          key: "shipped",
          statement: "George shipped the second model in 2018.",
          support: [7],
          subjects: [{ person: "founder" }],
        },
      ],
    },
  };
  return { context, input, george: george!, lex: lex!, lines };
}

function optionalActionFixture(knownProfiles = false) {
  const context = structuredClone(summaryQualityFixtures[0]!.context);
  const profile = context.people[0]!;
  profile.displayName = "Ada";
  if (!knownProfiles) context.people = [];
  const original = context.passages[0]!;
  const lines = [
    "The team discussed delivery of the report and the checklist.",
    "I will send the report after review.",
    "Ada will own the report delivery.",
    "The report is due Tuesday.",
    "I will review the checklist.",
    "Ada founded Example in 2015.",
  ];
  context.passages = lines.map((text, sequence) => ({
    ...original,
    evidenceId: crypto.randomUUID(),
    segmentId: crypto.randomUUID(),
    sourceUtteranceId: crypto.randomUUID(),
    sequence,
    assignment: { kind: "unknown" },
    text,
  }));
  context.coverage.passageCount = lines.length;
  const action = {
    claimId: "report",
    disposition: "commitment",
    commitmentEvidence: [2],
    ownerPersonId: knownProfiles ? "p1" : "p99",
    ownerEvidence: [3],
    dueDate: "Tuesday",
    dueDateEvidence: [4],
  };
  const input = {
    claims: [
      { id: "core", text: "Delivery discussed.", support: [1] },
      { id: "report", text: "Report delivery promised after review.", support: [2] },
      { id: "checklist", text: "Checklist review promised.", support: [5] },
    ],
    quickSummary: ["core"],
    detailedSummary: [],
    decisions: [],
    actionCandidates: [action],
    keywords: [],
    keyMoments: [],
    uncertainties: ["Review timing remains unresolved."],
    researchTargets: {
      version: "summary-research-v2",
      coverage: "complete",
      gaps: [],
      people: [{ key: "ada", name: "Ada", personId: action.ownerPersonId, support: [6] }],
      claims: [
        {
          key: "founded",
          statement: "Ada founded Example in 2015.",
          support: [6],
          subjects: [{ person: "ada" }, { entity: "Example" }],
        },
      ],
    },
  };
  return { context, input, profile, action };
}

void test("v14 retains independent action evidence with an unresolved owner and blocks personal research links", (t) => {
  const diagnostics = t.mock.method(console, "info", () => {});
  const { context, input } = optionalActionFixture();
  const original = structuredClone(input);
  const publication = interpretSummaryPublication("summary-v14", input, context, 128_000);
  const { analysis, researchTargets } = publication;
  assert.deepEqual(summaryAnalysisSchema.parse(analysis), analysis);
  assert.equal(analysis.nextSteps.length, 1);
  assert.equal(analysis.nextSteps[0]!.ownerPersonId, null);
  assert.equal(analysis.nextSteps[0]!.dueDate, "Tuesday");
  assert.deepEqual(
    analysis.nextSteps[0]!.action.citations,
    [1, 3].map((index) => ({
      evidenceId: context.passages[index]!.evidenceId,
      quote: context.passages[index]!.text,
    })),
  );
  assert.equal(analysis.uncertainties.length, 2);
  assert.equal(
    analysis.uncertainties[0],
    "Some proposed action owners could not be linked to known profiles.",
  );
  assert.equal(researchTargets!.people[0]!.personId, null);
  assert.deepEqual(researchTargets!.claims[0]!.personKeys, ["ada"]);
  assert.ok(researchTargets!.claims[0]!.needsClarification);
  const grouped = groupSummaryResearchTargets(researchTargets!);
  assert.equal(grouped.groups.size, 0);
  assert.deepEqual([...grouped.unresolved], ["founded"]);
  assert.deepEqual(analysis.memoryCandidates, []);
  assert.deepEqual(input, original);
  assert.equal(diagnostics.mock.callCount(), 1);
  const diagnostic: unknown = diagnostics.mock.calls[0]!.arguments[1];
  assert.deepEqual(diagnostic, {
    diagnostic: true,
    operation: "summary.actions",
    outcome: "skipped",
    scope: { workspaceId: context.workspaceId, noteId: context.source.noteId },
    stage: "publication",
    reason: "unknown-owner-profile",
  });
});

void test("v14 keeps a known anchored owner and the resolved research subject without diagnostics", (t) => {
  const diagnostics = t.mock.method(console, "info", () => {});
  const { context, input, profile } = optionalActionFixture(true);
  const { analysis, researchTargets } = interpretSummaryPublication(
    "summary-v14",
    input,
    context,
    128_000,
  );
  assert.equal(analysis.nextSteps[0]!.ownerPersonId, profile.personId);
  assert.equal(analysis.nextSteps[0]!.action.citations.length, 3);
  assert.equal(researchTargets!.people[0]!.personId, profile.personId);
  assert.equal(researchTargets!.claims[0]!.needsClarification, undefined);
  const grouped = groupSummaryResearchTargets(researchTargets!);
  assert.deepEqual([...grouped.groups.keys()], [`person:${profile.personId}`]);
  assert.equal(grouped.unresolved.size, 0);
  assert.deepEqual(analysis.uncertainties, input.uncertainties);
  assert.equal(diagnostics.mock.callCount(), 0);
});

void test("v14 omits only a locally invalid action, including unknown-owner witnesses, and preserves core/research", (t) => {
  const diagnostics = t.mock.method(console, "info", () => {});
  for (const change of [
    { commitmentEvidence: [] },
    { commitmentEvidence: [999] },
    { ownerEvidence: [999] },
    { dueDateEvidence: [999] },
    { dueDateEvidence: [] },
    { claimId: "missing" },
    // An existing profile without an identity anchor cannot acquire the action.
    { ownerPersonId: "p1", ownerEvidence: [1] },
  ]) {
    const { context, input, action, profile } = optionalActionFixture(true);
    input.actionCandidates = [
      { ...action, ownerPersonId: "p99", ...change },
      {
        ...action,
        claimId: "checklist",
        commitmentEvidence: [5],
      },
    ];
    const before = diagnostics.mock.callCount();
    const { analysis, researchTargets } = interpretSummaryPublication(
      "summary-v14",
      input,
      context,
      128_000,
    );
    assert.deepEqual(
      analysis.nextSteps.map((step) => step.action.text),
      ["Checklist review promised."],
    );
    assert.equal(analysis.nextSteps[0]!.ownerPersonId, profile.personId);
    assert.equal(analysis.quickSummary[0]!.text, "Delivery discussed.");
    assert.equal(researchTargets!.people[0]!.personId, profile.personId);
    assert.equal(researchTargets!.claims[0]!.needsClarification, undefined);
    assert.ok(analysis.uncertainties.some((reason) => reason.includes("were omitted")));
    assert.equal(diagnostics.mock.callCount() - before, 1);
  }
});

void test("v14 isolates the captured failure pattern: duplicate optional claim refs plus an unknown owner", (t) => {
  t.mock.method(console, "info", () => {});
  const { context, input, action } = optionalActionFixture();
  input.actionCandidates = [action, { ...action, commitmentEvidence: [5] }];
  const { analysis, researchTargets } = interpretSummaryPublication(
    "summary-v14",
    input,
    context,
    128_000,
  );
  assert.equal(analysis.nextSteps.length, 0);
  assert.equal(analysis.quickSummary.length, 1);
  assert.equal(researchTargets!.claims.length, 1);
  assert.ok(researchTargets!.claims[0]!.needsClarification);
  assert.ok(analysis.uncertainties.some((reason) => reason.includes("were omitted")));
});

void test("v14 classifies the final action citation bound locally rather than failing public projection", (t) => {
  t.mock.method(console, "info", () => {});
  const { context, input, action } = optionalActionFixture(true);
  const original = context.passages[0]!;
  context.passages = Array.from({ length: 25 }, (_, sequence) => ({
    ...original,
    evidenceId: crypto.randomUUID(),
    segmentId: crypto.randomUUID(),
    sourceUtteranceId: crypto.randomUUID(),
    sequence,
    text: `Ada will send report ${sequence} Tuesday.`,
  }));
  context.coverage.passageCount = context.passages.length;
  input.claims[1]!.support = Array.from({ length: 10 }, (_, index) => index + 1);
  input.actionCandidates = [
    {
      ...action,
      commitmentEvidence: Array.from({ length: 10 }, (_, index) => index + 11),
      ownerEvidence: [21],
      dueDateEvidence: [22],
    },
  ];
  const { analysis, researchTargets } = interpretSummaryPublication(
    "summary-v14",
    input,
    context,
    128_000,
  );
  assert.equal(analysis.nextSteps.length, 0);
  assert.equal(analysis.quickSummary.length, 1);
  assert.equal(researchTargets!.claims.length, 1);
  assert.ok(analysis.uncertainties.some((reason) => reason.includes("were omitted")));
  assert.throws(
    () => interpretSummaryPublication("summary-v13", input, context, 128_000),
    SummaryOutputValidationError,
  );
});

void test("v14 keeps core citation, claim-reference, compression and shape rejection strict; old pins stay strict", (t) => {
  t.mock.method(console, "info", () => {});
  const { context, input } = optionalActionFixture();
  for (const version of ["summary-v11", "summary-v12", "summary-v13"]) {
    assert.throws(
      () => interpretSummaryPublication(version, input, context, 128_000),
      SummaryOutputValidationError,
    );
  }
  for (const change of [
    { claims: [{ ...input.claims[0]!, support: [999] }] },
    { quickSummary: ["missing"] },
    { claims: [{ ...input.claims[0]!, text: "Repeated ".repeat(100) }, ...input.claims.slice(1)] },
    { actionCandidates: [{ ...input.actionCandidates[0]!, ownerPersonId: "s1" }] },
  ]) {
    assert.throws(
      () => interpretSummaryPublication("summary-v14", { ...input, ...change }, context, 128_000),
      SummaryOutputValidationError,
    );
  }
});

void test("v12 preserves cited propositions, separates attribution, and withholds unresolved personal subjects", () => {
  const { context, input, george, lex, lines } = researchSubjectFixture();
  function publish() {
    const manifest = interpretSummaryPublication(
      "summary-v12",
      input,
      context,
      128_000,
    ).researchTargets!;
    assert.deepEqual(summaryResearchTargetsSchema.parse(manifest), manifest);

    return manifest;
  }

  const manifest = publish();
  assert.equal(manifest.coverage, "incomplete");
  assert.equal(manifest.claims.length, 8);
  assert.deepEqual(
    manifest.people.map(({ name, personId }) => [name, personId]),
    [
      ["George Hotz", george.personId],
      ["George Hotz", george.personId],
      ["Elon", null],
      ["Unidentified speaker", null],
    ],
  );
  const [devices, founded, question, quote, unknown, wrongWitness, dangling, shipped] =
    manifest.claims;
  assert.deepEqual(devices!.speakerIds, [george.personId, lex.personId]);
  assert.deepEqual(devices!.entitySubjects, ["Comma"]);
  assert.deepEqual(devices!.personKeys, []);
  assert.deepEqual(
    devices!.citations.map(({ quote }) => quote),
    [lines[0], lines[4]],
  );
  assert.deepEqual(founded!.personKeys, ["founder"]);
  assert.deepEqual(shipped!.personKeys, ["founder"]);
  assert.deepEqual(
    shipped!.citations.map(({ quote }) => quote),
    [lines[6]],
  );
  assert.equal(shipped!.needsClarification, undefined);
  assert.deepEqual(question!.speakerIds, [lex.personId]);
  assert.deepEqual(question!.personKeys, ["guest"]);
  assert.deepEqual(quote!.speakerIds, [george.personId]);
  assert.deepEqual(quote!.personKeys, ["elon"]);
  assert.deepEqual(quote!.entitySubjects, ["Comma"]);
  assert.deepEqual(unknown!.speakerIds, []);
  assert.deepEqual(dangling!.personKeys, ["missing"]);
  assert.ok([devices, founded, question].every((candidate) => !candidate!.needsClarification));
  assert.ok(
    [quote, unknown, wrongWitness, dangling].every((candidate) => candidate!.needsClarification),
  );

  context.passages[1]!.assignment = { kind: "unassigned" };
  context.passages[1]!.attributionRevision++;
  george.mentionAmbiguous = true;
  const changed = publish();
  assert.ok(changed.claims[1]!.needsClarification);
  assert.deepEqual(changed.claims[1]!.speakerIds, []);
  assert.ok(changed.claims[2]!.needsClarification);
});

void test("v12 labels each citation from the snapshot even with no personal subjects or mentions", () => {
  const { context, input, george, lex } = researchSubjectFixture();
  const targets = {
    ...input.researchTargets,
    people: [],
    claims: [
      {
        key: "devices",
        statement: "Comma builds devices.",
        subjects: [{ entity: "Comma" }],
        support: [1, 3, 6, 7],
      },
    ],
  };
  const manifest = interpretSummaryPublication(
    "summary-v12",
    { ...input, researchTargets: targets },
    context,
    128_000,
  ).researchTargets!;
  const claim = manifest.claims[0]!;
  const georgeSpeaker = { personId: george.personId, name: george.displayName };
  assert.deepEqual(manifest.people, []);
  assert.deepEqual(claim.personKeys, []);
  assert.deepEqual(claim.speakersByCitation, [
    georgeSpeaker,
    { personId: lex.personId, name: lex.displayName },
    null,
    georgeSpeaker,
  ]);
  assert.deepEqual(claim.speakerIds, [george.personId, lex.personId]);
  assert.equal(
    summaryResearchTargetsSchema.safeParse({
      ...manifest,
      claims: [{ ...claim, speakersByCitation: [georgeSpeaker] }],
    }).success,
    false,
  );
});

void test("v12 requires a matching cited assignment for mixed-speaker self claims and retains explicit reported-speech ambiguity", () => {
  const { context, input } = researchSubjectFixture();
  const reason = "It is unclear whose experience the reported statement describes.";
  const mixed = { statement: "George founded Comma.", support: [2, 3] };
  const targets = {
    ...input.researchTargets,
    claims: [
      { ...mixed, key: "ok", subjects: [{ person: "founder", self: 2 }] },
      { ...mixed, key: "wrong_assignment", subjects: [{ person: "founder", self: 3 }] },
      { ...mixed, key: "outside_support", subjects: [{ person: "founder", self: 7 }] },
      { ...mixed, key: "no_witness", subjects: [{ person: "founder" }] },
      {
        key: "report",
        statement: "Someone designed the prototype.",
        support: [4],
        subjects: [],
        needsClarification: reason,
      },
    ],
  };
  const manifest = interpretSummaryPublication(
    "summary-v12",
    { ...input, researchTargets: targets },
    context,
    128_000,
  ).researchTargets!;
  assert.equal(manifest.claims.length, 5);
  const [ok, wrong, outside, absent, report] = manifest.claims;
  assert.equal(ok!.needsClarification, undefined);
  assert.ok([wrong, outside, absent].every((claim) => claim!.needsClarification));
  assert.equal(report!.needsClarification, reason);
  assert.deepEqual(report!.personKeys, []);
  assert.equal(report!.speakersByCitation![0]?.name, "George Hotz");
});

void test("historical prompt pins retain their original model and publication contract", () => {
  const fixture = summaryQualityFixtures[0]!;
  const output = fixture.controls.find((control) => control.kind === "authored-positive")!.output;
  for (const version of ["summary-v1", "summary-v2", "summary-v3", "summary-v4"]) {
    assert.deepEqual(summaryModelOutputSchema(version).parse(output), output);
    assert.deepEqual(interpretSummaryOutput(version, output, fixture.context), output);
    assert.equal(
      summaryModelOutputSchema(version).safeParse({ ...output, detailedSummary: [] }).success,
      false,
    );
    assert.throws(
      () => interpretSummaryOutput(version, { ...output, detailedSummary: [] }, fixture.context),
      SummaryOutputValidationError,
    );
  }
  assert.throws(
    () => interpretSummaryOutput("summary-v5", output, fixture.context),
    SummaryOutputValidationError,
  );
});

void test("the public DTO accepts empty detail while still requiring quick-summary evidence", () => {
  const fixture = summaryQualityFixtures[0]!;
  const output = fixture.controls.find((control) => control.kind === "authored-positive")!.output;
  const concise = { ...output, detailedSummary: [] };
  assert.deepEqual(summaryAnalysisSchema.parse(concise), concise);
  assert.equal(summaryAnalysisSchema.safeParse({ ...concise, quickSummary: [] }).success, false);
  assert.equal(
    summaryAnalysisSchema.safeParse({
      ...concise,
      quickSummary: [{ ...concise.quickSummary[0]!, citations: [] }],
    }).success,
    false,
  );
});
void test("model schema selection rejects unknown pins and exports the private v5 contract", () => {
  assert.throws(() => summaryModelOutputSchema("__proto__"), /Unsupported/);
  const schema = z.toJSONSchema(summaryModelOutputSchema("summary-v5"));
  assert.ok(schema.required?.includes("claims"));
  assert.ok(schema.required?.includes("actionCandidates"));
  assert.ok(!schema.required?.includes("memoryCandidates"));
  assert.equal(
    createHash("sha256").update(JSON.stringify(schema)).digest("hex"),
    "d09e80b6dd1f8ddbfc6bf5973df149fbec7cd23f87870fade9070fab215840e9",
    "Accepted v5 jobs retain the same model-output contract",
  );
});

void test("v6 adds reference guidance without changing the v5 schema or accepted output shape", () => {
  const historical = z.toJSONSchema(summaryModelOutputSchema("summary-v5"));
  const current = z.toJSONSchema(summaryModelOutputSchema("summary-v6"));
  assert.equal(
    createHash("sha256").update(JSON.stringify(current)).digest("hex"),
    "9d1af0f5a99620008e71b23c15aceb4558a5677e8b9e721dc5c8503889c51955",
  );
  assert.equal(current.additionalProperties, false);
  for (const section of ["quickSummary", "detailedSummary", "decisions"]) {
    const field = current.properties?.[section];
    const oldField = historical.properties?.[section];
    assert.ok(field && typeof field === "object");
    assert.ok(oldField && typeof oldField === "object");
    assert.match(field.description ?? "", /claims\[\]\.id/u);
    assert.match(field.description ?? "", /prose/u);
    assert.equal(oldField.description, undefined);
    const validation = { ...field };
    delete validation.description;
    assert.deepEqual(validation, oldField);
  }
  assert.match(JSON.stringify(current.properties?.decisions), /Put decision prose in claims/u);
});

void test("v7 pins the one-quick/optional-detail contract independently of v5 and v6", () => {
  const schema = z.toJSONSchema(summaryModelOutputSchema("summary-v7"));
  assert.equal(
    createHash("sha256").update(JSON.stringify(schema)).digest("hex"),
    "530bccc1c2aa8a0222e98694b2673711c31020b321fad48ffb07133db47ee279",
  );
});

void test("v8 keeps the v7 evidence contract and refuses invalid citations without repair", () => {
  assert.equal(summaryModelOutputSchema("summary-v8"), summaryModelOutputSchema("summary-v7"));
  const fixture = summaryQualityFixtures[0]!;
  const passage = fixture.context.passages[0]!;
  const draft = {
    claims: [
      {
        id: "c1",
        text: "Discussion continued.",
        support: [{ evidenceId: passage.evidenceId, quote: passage.text }],
      },
    ],
    quickSummary: ["c1"],
    detailedSummary: [],
    decisions: [],
    actionCandidates: [],
    keywords: [],
    keyMoments: [],
    uncertainties: [],
  };
  assert.deepEqual(
    interpretSummaryOutput("summary-v8", draft, fixture.context),
    interpretSummaryOutput("summary-v7", draft, fixture.context),
  );
  draft.claims[0]!.support[0]!.quote = "This quote is not in the source.";
  const original = structuredClone(draft);
  assert.throws(
    () => interpretSummaryOutput("summary-v8", draft, fixture.context),
    SummaryOutputValidationError,
  );
  assert.deepEqual(draft, original);
});

void test("v6 projects decision IDs and rejects prose references without rewriting the draft", () => {
  const fixture = summaryQualityFixtures.find((item) => item.id === "conditional-decision")!;
  const positive = fixture.controls.find((control) => control.kind === "authored-positive")!.output;
  const statements = [...positive.quickSummary, ...positive.detailedSummary];
  const draft = {
    claims: statements.map((statement, index) => ({
      id: `c${index + 1}`,
      text: statement.text,
      support: structuredClone(statement.citations),
    })),
    quickSummary: positive.quickSummary.map((_, index) => `c${index + 1}`),
    detailedSummary: positive.detailedSummary.map(
      (_, index) => `c${index + positive.quickSummary.length + 1}`,
    ),
    decisions: ["c1"],
    actionCandidates: [],
    keywords: [],
    keyMoments: [],
    uncertainties: [],
  };
  const original = structuredClone(draft);
  const projected = interpretSummaryOutput("summary-v6", draft, fixture.context);
  assert.deepEqual(projected.decisions, [
    { text: draft.claims[0]!.text, citations: draft.claims[0]!.support },
  ]);
  assert.deepEqual(projected, interpretSummaryOutput("summary-v5", draft, fixture.context));
  assert.deepEqual(draft, original);

  const shortProse = { ...draft, decisions: ["The team agreed to a pilot."] };
  // Under 80 characters still isn't a claim reference. The application rejects
  // it rather than guessing which claim the model intended.
  assert.equal(summaryModelOutputSchema("summary-v6").safeParse(shortProse).success, true);
  for (const version of ["summary-v5", "summary-v6"]) {
    assert.throws(
      () => interpretSummaryOutput(version, shortProse, fixture.context),
      SummaryOutputValidationError,
    );
    const longProse = { ...draft, decisions: ["A decision stated as prose. ".padEnd(85, "x")] };
    const parsed = summaryModelOutputSchema(version).safeParse(longProse);
    assert.equal(parsed.success, false);
    if (!parsed.success) {
      assert.deepEqual(
        parsed.error.issues.map(({ code, path }) => ({ code, path })),
        [{ code: "too_big", path: ["decisions", 0] }],
      );
    }
  }
  assert.deepEqual(shortProse.decisions, ["The team agreed to a pilot."]);
  assert.deepEqual(
    interpretSummaryOutput("summary-v6", { ...draft, decisions: [] }, fixture.context).decisions,
    [],
  );
});

void test("publication errors do not expose source or model content", () => {
  const fixture = summaryQualityFixtures[0]!;
  for (const version of ["summary-v5", "summary-v6"]) {
    assert.throws(
      () => interpretSummaryOutput(version, { claims: "private-content-marker" }, fixture.context),
      (error: unknown) =>
        error instanceof SummaryOutputValidationError &&
        !error.message.includes("private-content-marker"),
    );
  }
});

void test("v11 resolves every core witness and quarantines only invalid research rows", () => {
  const snapshot = structuredClone(summaryQualityFixtures[0]!.context);
  const ada = snapshot.people.find((person) => person.displayName === "Ada")!;
  const profile = `p${snapshot.people.indexOf(ada) + 1}`;
  const passage = snapshot.passages[0]!;
  const sentences = [
    "Ada will send it.",
    "It is due on Tuesday.",
    "Ada founded Example.",
    "Bryn founded Other.",
  ];
  passage.text = sentences.join(" ");
  snapshot.passages = [
    passage,
    { ...passage, evidenceId: crypto.randomUUID(), text: sentences[0]! },
  ];
  snapshot.coverage.passageCount = 2;
  const action = {
    claimId: "c1",
    disposition: "commitment",
    ownerPersonId: profile,
    dueDate: "Tuesday",
    commitmentEvidence: [1],
    ownerEvidence: [5],
    dueDateEvidence: [2],
  };
  const draft = {
    claims: [{ id: "c1", text: "Ada will send it.", support: [5] }],
    quickSummary: ["c1"],
    detailedSummary: [],
    decisions: ["c1"],
    actionCandidates: [action],
    keywords: [],
    uncertainties: [],
    keyMoments: [{ title: "Commitment", claimId: "c1" }],
    researchTargets: {
      version: "summary-research-v1",
      coverage: "complete",
      gaps: [],
      people: [
        { key: "ada", name: "Ada", personId: profile, support: [3] },
        { key: "missing", name: "Missing", personId: null, support: [999] },
        { key: "bryn", name: "Bryn", personId: null, support: [4] },
      ],
      claims: [
        { key: "ok", statement: sentences[2], personKeys: ["ada"], support: [3] },
        { key: "wrong_subject", statement: sentences[2], personKeys: ["ada"], support: [4] },
        {
          key: "invalid",
          statement: "Missing was present.",
          personKeys: ["missing"],
          support: [99],
        },
      ],
    },
  };
  const { analysis, researchTargets } = interpretSummaryPublication(
    "summary-v11",
    draft,
    snapshot,
    128_000,
  );
  const repeated = { evidenceId: snapshot.passages[1]!.evidenceId, quote: sentences[0] };
  for (const statement of [
    analysis.quickSummary[0],
    analysis.decisions[0],
    analysis.keyMoments[0]?.significance,
  ]) {
    assert.deepEqual(statement?.citations, [repeated]);
  }
  assert.deepEqual(analysis.nextSteps[0]?.action.citations, [
    repeated,
    ...sentences.slice(0, 2).map((quote) => ({ evidenceId: passage.evidenceId, quote })),
  ]);
  assert.equal(analysis.nextSteps[0]?.ownerPersonId, ada.personId);
  assert.equal(researchTargets?.coverage, "incomplete");
  assert.deepEqual(
    researchTargets?.people.map((person) => person.personId),
    [ada.personId, null],
  );
  assert.deepEqual(
    researchTargets?.claims.map((claim) => claim.key),
    ["ok"],
  );
  assert.deepEqual(researchTargets?.claims[0]?.citations, [
    { evidenceId: passage.evidenceId, quote: sentences[2] },
  ]);
  for (const field of ["commitmentEvidence", "ownerEvidence", "dueDateEvidence"]) {
    assert.throws(
      () =>
        interpretSummaryOutput(
          "summary-v11",
          { ...draft, actionCandidates: [{ ...action, [field]: [999] }] },
          snapshot,
        ),
      /action candidate/,
    );
  }
  assert.throws(
    () =>
      interpretSummaryOutput(
        "summary-v11",
        { ...draft, claims: [{ ...draft.claims[0], support: [999] }] },
        snapshot,
      ),
    /did not cite/,
  );
});

void test("v11 bounds expanded optional output and preserves exact Unicode across long runs", () => {
  const context = structuredClone(summaryQualityFixtures[0]!.context);
  const passage = context.passages[0]!;
  const long = "a" + "😀".repeat(26_000);
  passage.text = `${long} other short words.`;
  const draft = {
    claims: [{ id: "c1", text: "Discussed.", support: [1, 2] }],
    quickSummary: ["c1"],
    detailedSummary: [],
    decisions: [],
    actionCandidates: [],
    keywords: [],
    uncertainties: [],
    keyMoments: [],
    researchTargets: {
      version: "summary-research-v1",
      coverage: "complete",
      gaps: [],
      people: [],
      claims: Array.from({ length: 8 }, (_, index) => ({
        key: `r${index}`,
        statement: `External claim ${index}.`,
        personKeys: [],
        support: [1, 2, 3, 4],
      })),
    },
  };
  const { analysis, researchTargets } = interpretSummaryPublication(
    "summary-v11",
    draft,
    context,
    4096,
  );
  const quotes = analysis.quickSummary[0]!.citations.map((c) => c.quote);
  assert.ok(long.startsWith(quotes.join("")));
  assert.ok(quotes.every((quote) => !/[\uD800-\uDFFF]/u.test(quote) && quote.length <= 4000));
  assert.equal(researchTargets?.coverage, "incomplete");
  assert.equal(researchTargets?.claims.length, 1);
  assert.ok(new TextEncoder().encode(JSON.stringify(researchTargets)).byteLength <= 4096);
});

void test("v11 keeps a pinned full name citable across initial and length boundaries", () => {
  const context = structuredClone(summaryQualityFixtures[0]!.context);
  const name = "J. Robert Oppenheimer";
  context.people[0]!.displayName = name;
  const text = `${"word ".repeat(62)}${name} spoke. Bryn replied.`;
  context.passages = [{ ...context.passages[0]!, text }];
  context.coverage.passageCount = 1;
  const projection = projectSummaryEvidence(context);
  const mentions = projection.view.excerpts.filter(([, , quote]) => quote.includes(name));
  assert.equal(mentions.length, 1);
  const [handle, , quote] = mentions[0]!;
  assert.equal(quote, `${name} spoke.`);
  const support = [handle];
  const draft = {
    claims: [{ id: "c1", text: `${name} spoke.`, support }],
    quickSummary: ["c1"],
    detailedSummary: [],
    decisions: [],
    actionCandidates: [],
    keywords: [],
    uncertainties: [],
    keyMoments: [{ title: "Statement", claimId: "c1" }],
    researchTargets: {
      version: "summary-research-v1",
      coverage: "complete",
      gaps: [],
      claims: [],
      people: [{ key: "subject", name, personId: "p1", support }],
    },
  };
  const result = interpretSummaryPublication("summary-v11", draft, context, 128_000);
  const citations = [{ evidenceId: context.passages[0]!.evidenceId, quote }];
  assert.deepEqual(result.analysis.keyMoments[0]?.significance.citations, citations);
  assert.equal(result.researchTargets?.coverage, "complete");
  assert.deepEqual(result.researchTargets?.people, [
    { key: "subject", name, personId: context.people[0]!.personId, citations },
  ]);
});
