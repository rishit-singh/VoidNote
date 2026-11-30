import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { z } from "zod";

import { summaryAnalysisSchema } from "../../src/contracts/analysis";
import {
  interpretSummaryPublication,
  summaryModelOutputSchema,
  SummaryOutputValidationError,
} from "../../src/ai/summary/output";
import { summaryQualityFixtures } from "./fixtures/summary-quality";
import { projectSummaryEvidence } from "../../src/ai/summary/projection";

function interpretSummaryOutput(
  version: string,
  input: unknown,
  context: Parameters<typeof interpretSummaryPublication>[2],
) {
  return interpretSummaryPublication(version, input, context, 128_000).analysis;
}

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
