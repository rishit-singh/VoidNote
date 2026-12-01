import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

import { projectSummaryResearchTargets } from "../../src/ai/summary/draft";
import {
  interpretSummaryPublication,
  summaryModelOutputSchema,
  SummaryOutputValidationError,
} from "../../src/ai/summary/output";
import { renderSummaryPrompt } from "../../src/ai/summary/instructions";
import { summaryResearchTargetsSchema } from "../../src/contracts/analysis/research-targets";
import {
  groupSummaryResearchTargets,
  prepareSummaryResearchTargets,
  summaryResearchCommandId,
} from "../../src/db/research/summary-admission";
import { summaryQualityFixtures } from "./fixtures/summary-quality";

const workspaceId = "10000000-0000-4000-8000-000000000001";
const summaryId = "10000000-0000-4000-8000-000000000002";
const personId = "10000000-0000-4000-8000-000000000003";
const secondaryId = "10000000-0000-4000-8000-000000000004";
const context = summaryQualityFixtures[0]!.context;
const passage = context.passages[0]!;
const citations = [{ evidenceId: passage.evidenceId, quote: passage.text }];
const manifest = summaryResearchTargetsSchema.parse({
  version: "summary-research-v1",
  coverage: "complete",
  gaps: [],
  people: [{ key: "p1", name: "A person", personId: null, citations }],
  claims: [{ key: "r1", statement: "A checkable claim", personKeys: ["p1"], citations }],
});

const draft = {
  claims: [{ id: "c1", text: "Discussion continued.", support: citations }],
  quickSummary: ["c1"],
  detailedSummary: [],
  decisions: [],
  actionCandidates: [],
  keywords: [],
  keyMoments: [],
  uncertainties: [],
};

void test("v9 projects the identical concise Summary and retains research separately", () => {
  const current = { ...draft, researchTargets: manifest };
  assert.deepEqual(
    interpretSummaryPublication("summary-v9", current, context, 128_000).analysis,
    interpretSummaryPublication("summary-v8", draft, context, 128_000).analysis,
  );
  assert.deepEqual(
    interpretSummaryPublication("summary-v9", current, context, 128_000).researchTargets,
    manifest,
  );
  assert.equal(
    interpretSummaryPublication("summary-v8", draft, context, 128_000).researchTargets,
    null,
  );
  assert.equal(summaryModelOutputSchema("summary-v8").safeParse(current).success, false);
  assert.ok(
    z.toJSONSchema(summaryModelOutputSchema("summary-v9")).required?.includes("researchTargets"),
  );
  assert.match(renderSummaryPrompt("summary-v9", context).user, /Maximum combined/);
});

void test("v10 retains supported targets, severs a wrong identity, and never narrows a claim's subjects", () => {
  const snapshot = structuredClone(context);
  snapshot.passages[0]!.text =
    "Ada was born in London. Ada and Bryn founded the company. The train arrived at noon.";
  const citation = [{ evidenceId: passage.evidenceId, quote: snapshot.passages[0]!.text }];
  const ada = snapshot.people.find((person) => person.displayName === "Ada")!;
  const bryn = snapshot.people.find((person) => person.displayName === "Bryn")!;
  const core = { ...draft, claims: [{ ...draft.claims[0]!, support: citation }] };
  const person = (key: string, name: string, personId: string) => ({
    key,
    name,
    personId,
    citations: citation,
  });
  const claim = (key: string, personKeys: string[], statement = "The train arrived at noon.") => ({
    key,
    personKeys,
    statement,
    citations: [{ evidenceId: passage.evidenceId, quote: statement }],
  });
  const input = {
    ...core,
    researchTargets: {
      ...manifest,
      people: [
        person("ada", "Ada", ada.personId),
        person("bryn", "Bryn", ada.personId),
        person("invalid", "Missing name", bryn.personId),
        person("collision", "Ada", ada.personId),
      ],
      claims: [
        claim("ada_only", ["ada"], "Ada was born in London."),
        claim("both", ["ada", "bryn"], "Ada and Bryn founded the company."),
        claim("independent", []),
        claim("missing", ["invalid"]),
        claim("collision", []),
        claim("ambiguous", ["collision"]),
        { ...claim("bad_quote", []), citations: [{ ...citation[0], quote: "absent" }] },
        { ...claim("short", []), statement: " x " },
      ],
    },
  };
  const original = structuredClone(input);
  const { analysis, researchTargets } = interpretSummaryPublication(
    "summary-v10",
    input,
    snapshot,
    128_000,
  );
  assert.deepEqual(
    analysis,
    interpretSummaryPublication("summary-v8", core, snapshot, 128_000).analysis,
  );
  assert.deepEqual(input, original);
  assert.ok(researchTargets);
  assert.deepEqual(
    researchTargets.people.map(({ key, personId }) => [key, personId]),
    [
      ["ada", ada.personId],
      ["bryn", null],
    ],
  );
  assert.deepEqual(
    researchTargets.claims.map(({ key, personKeys }) => [key, personKeys]),
    [
      ["ada_only", ["ada"]],
      ["both", ["ada", "bryn"]],
      ["independent", []],
    ],
  );
  assert.equal(researchTargets.coverage, "incomplete");
  assert.ok(researchTargets.gaps.some((gap) => gap.includes("profile links")));
  const source = {
    summary: { id: summaryId, noteId: snapshot.source.noteId },
    reference: {
      snapshotId: snapshot.snapshotId,
      profiles: [{ personId: ada.personId, revision: ada.revision }],
    },
    researchTargets: summaryResearchTargetsSchema.parse(researchTargets),
  } as Parameters<typeof prepareSummaryResearchTargets>[1];
  const rows = prepareSummaryResearchTargets(workspaceId, source, null, new Map());
  assert.deepEqual(
    rows.filter((row) => row.kind === "assignment").map((row) => row.targetKeys),
    [["ada_only"], ["independent"]],
  );
  const adaAssignment = rows.find(
    (row) => row.kind === "assignment" && row.targetKeys?.includes("ada_only"),
  );
  assert.equal(adaAssignment?.payload?.personId, ada.personId);
  assert.deepEqual(adaAssignment?.payload?.factRequests, [
    { key: "ada_only", question: "Ada was born in London." },
  ]);
  assert.equal(rows.find((row) => row.key === "claim:both")?.status, "unresolved");
  ada.mentionAmbiguous = true;
  const ambiguous = interpretSummaryPublication(
    "summary-v10",
    input,
    snapshot,
    128_000,
  ).researchTargets!;
  assert.equal(ambiguous.people.find((person) => person.key === "ada")?.personId, null);
  assert.deepEqual(
    [...groupSummaryResearchTargets(ambiguous).groups.keys()],
    ["claim:independent"],
  );
});

void test("v10 quarantines explicit subject mismatches before grouping paid work", () => {
  const snapshot = structuredClone(context);
  const source = snapshot.passages[0]!;
  const ada = snapshot.people.find((person) => person.displayName === "Ada")!;
  const bryn = snapshot.people.find((person) => person.displayName === "Bryn")!;
  const aboutAda = "Ada founded the club.";
  const aboutBryn = "Bryn led the investigation.";
  const shared = "Ada and Bryn met in London.";
  const pronoun = "She graduated in 1980.";
  const independent = "The train arrived at noon.";
  source.text = [aboutAda, aboutBryn, shared, pronoun, independent].join(" ");
  const cite = (quote: string) => [{ evidenceId: source.evidenceId, quote }];
  const claim = (key: string, personKeys: string[], statement: string, quote = statement) => ({
    key,
    personKeys,
    statement,
    citations: cite(quote),
  });
  const targets = {
    ...manifest,
    people: [
      { key: "ada", name: "Ada", personId: ada.personId, citations: cite(aboutAda) },
      { key: "bryn", name: "Bryn", personId: bryn.personId, citations: cite(aboutBryn) },
    ],
    claims: [
      claim("wrong", ["ada"], aboutBryn),
      claim("excess", ["bryn", "ada"], aboutBryn),
      claim("missing", ["ada"], shared),
      claim("no_keys", [], aboutBryn),
      claim("statement_conflict", ["ada"], aboutBryn, pronoun),
      claim("quote_conflict", ["ada"], pronoun, aboutBryn),
      claim("no_keys_in_quote", [], pronoun, aboutBryn),
      claim("ada_ok", ["ada"], aboutAda),
      claim("bryn_ok", ["bryn"], aboutBryn),
      claim("both_ok", ["ada", "bryn"], shared),
      claim("independent", [], independent),
      claim("pronoun_quote", ["ada"], aboutAda, pronoun),
      claim("pronoun_statement", ["bryn"], pronoun, aboutBryn),
      claim("pronouns", ["bryn"], pronoun),
    ],
  };
  const core = { ...draft, claims: [{ ...draft.claims[0]!, support: cite(aboutAda) }] };
  const input = { ...core, researchTargets: targets };
  const current = interpretSummaryPublication("summary-v10", input, snapshot, 128_000);
  const historical = interpretSummaryPublication("summary-v9", input, snapshot, 128_000);
  assert.deepEqual(historical.researchTargets, targets);
  assert.deepEqual(current.analysis, historical.analysis);
  const projected = current.researchTargets!;
  assert.deepEqual(projected.people, targets.people);
  assert.equal(projected.coverage, "incomplete");
  assert.ok(projected.gaps.some((gap) => gap.includes("subject list")));
  const groups = groupSummaryResearchTargets(projected).groups;
  assert.deepEqual(
    [...groups.values()]
      .flat()
      .map((entry) => entry.key)
      .sort(),
    [
      "ada_ok",
      "bryn_ok",
      "both_ok",
      "independent",
      "pronoun_quote",
      "pronoun_statement",
      "pronouns",
    ].sort(),
  );
  assert.deepEqual(
    groups.get("claim:independent")?.map((entry) => entry.key),
    ["independent"],
  );
  assert.deepEqual(projected.claims.find((entry) => entry.key === "both_ok")?.personKeys, [
    "ada",
    "bryn",
  ]);

  // Omitting the manifest person cannot disguise a known pinned name as a non-person fact.
  const omitted = interpretSummaryPublication(
    "summary-v10",
    {
      ...core,
      researchTargets: {
        ...targets,
        people: [],
        claims: [claim("no_keys", [], aboutBryn), claim("independent", [], independent)],
      },
    },
    snapshot,
    128_000,
  );
  assert.deepEqual(
    omitted.researchTargets?.claims.map((entry) => entry.key),
    ["independent"],
  );
});

void test("v10 action owner names require a unique full-passage anchor unless the speaker is directly assigned", () => {
  const snapshot = structuredClone(context);
  const ada = snapshot.people.find((person) => person.displayName === "Ada")!;
  const bryn = snapshot.people.find((person) => person.displayName === "Bryn")!;
  const source = snapshot.passages[0]!;
  source.text = "Adam will call. Ada will write. I will help.";
  source.assignment = { kind: "person", personId: bryn.personId };
  const cite = (quote: string) => [{ evidenceId: source.evidenceId, quote }];
  const input = {
    ...draft,
    claims: [{ ...draft.claims[0]!, support: cite("I will help.") }],
    actionCandidates: [
      {
        claimId: "c1",
        disposition: "commitment",
        ownerPersonId: ada.personId,
        ownerEvidence: cite("Ada"),
        commitmentEvidence: cite("I will help."),
        dueDate: null,
        dueDateEvidence: [],
      },
    ],
    researchTargets: { ...manifest, people: [], claims: [] },
  };
  const publish = (pin = "summary-v10") =>
    interpretSummaryPublication(pin, input, snapshot, 128_000).analysis;
  assert.equal(publish().nextSteps[0]?.ownerPersonId, ada.personId);

  source.text = "Adam will call. I will help.";
  assert.throws(() => publish(), /action candidate had invalid/u);
  assert.equal(publish("summary-v9").nextSteps[0]?.ownerPersonId, ada.personId);

  source.text = "Ada will call. I will help.";
  ada.mentionAmbiguous = true;
  assert.throws(() => publish(), /action candidate had invalid/u);
  assert.equal(publish("summary-v9").nextSteps[0]?.ownerPersonId, ada.personId);
  delete ada.mentionAmbiguous;
  bryn.displayName = ada.displayName;
  assert.throws(() => publish(), /action candidate had invalid/u);
  ada.mentionAmbiguous = true;
  input.actionCandidates[0]!.ownerEvidence = cite("I will help.");
  source.assignment = { kind: "person", personId: ada.personId };
  assert.equal(publish().nextSteps[0]?.ownerPersonId, ada.personId);
});

void test("v10 requires a complete name within an exact cited occurrence in the pinned passage", () => {
  const snapshot = structuredClone(context);
  const source = snapshot.passages[0]!;
  const ada = snapshot.people.find((person) => person.displayName === "Ada")!;
  source.assignment = { kind: "person", personId: ada.personId };
  const support = [{ evidenceId: source.evidenceId, quote: "Discussion continued." }];
  for (const [text, quote, anchored] of [
    ["Adam spoke.", "Ada", false],
    ["𐐀Ada spoke.", "Ada spoke", false],
    ["Ada spoke earlier. They thanked Adam.", "thanked Ada", false],
    ["Ada\u0301 spoke. BrynAda spoke.", "Ada", false],
    ["Adam spoke. Later Ada spoke.", "Ada", true],
    ["BrynAda spoke. Ada spoke again.", "Ada spoke", true],
  ] as const) {
    source.text = `Discussion continued. ${text}`;
    const person = {
      ...manifest.people[0]!,
      name: "Ada",
      personId: ada.personId,
      citations: [{ evidenceId: source.evidenceId, quote }],
    };
    const researchTargets = {
      ...manifest,
      people: [person],
      claims: [{ ...manifest.claims[0]!, citations: support }],
    };
    const input = { ...draft, claims: [{ ...draft.claims[0]!, support }], researchTargets };
    const current = interpretSummaryPublication("summary-v10", input, snapshot, 128_000);
    assert.deepEqual(current.researchTargets?.people, anchored ? [person] : []);
    assert.deepEqual(current.researchTargets?.claims, anchored ? researchTargets.claims : []);
    assert.equal(current.researchTargets?.coverage, anchored ? "complete" : "incomplete");
    const historical = interpretSummaryPublication("summary-v9", input, snapshot, 128_000);
    assert.deepEqual(historical.researchTargets, researchTargets);
    assert.deepEqual(current.analysis, historical.analysis);
  }
});

void test("v10's optional field does not weaken any core evidence, references, schema, or byte limits", () => {
  const current = { ...draft, researchTargets: "not an inventory" };
  assert.deepEqual(summaryModelOutputSchema("summary-v10").parse(current), current);
  assert.equal(summaryModelOutputSchema("summary-v9").safeParse(current).success, false);
  for (const input of [current, draft]) {
    const value = interpretSummaryPublication("summary-v10", input, context, 128_000);
    assert.equal(value.researchTargets?.coverage, "incomplete");
  }
  const badCitation = [{ evidenceId: passage.evidenceId, quote: "not in the passage" }];
  for (const input of [
    { ...current, unexpected: true },
    { ...current, quickSummary: ["prose"] },
    { ...current, claims: [...draft.claims, { id: "unused", text: "Bad.", support: badCitation }] },
    {
      ...current,
      actionCandidates: [
        {
          claimId: "c1",
          disposition: "question",
          commitmentEvidence: badCitation,
          ownerPersonId: null,
          ownerEvidence: [],
          dueDate: null,
          dueDateEvidence: [],
        },
      ],
    },
    { ...current, claims: [{ ...draft.claims[0], text: "word ".repeat(190) }] },
  ]) {
    assert.throws(
      () => interpretSummaryPublication("summary-v10", input, context, 128_000),
      SummaryOutputValidationError,
    );
  }
  const oversized = { ...draft, researchTargets: "🛤".repeat(1000) };
  assert.throws(
    () =>
      interpretSummaryPublication(
        "summary-v10",
        oversized,
        context,
        JSON.stringify(oversized).length,
      ),
    SummaryOutputValidationError,
  );
  const expanded = {
    ...draft,
    decisions: ["c1"],
    keyMoments: [{ title: "Moment", claimId: "c1" }],
  };
  const projected = interpretSummaryPublication("summary-v10", expanded, context, 128_000).analysis;
  const bytes = new TextEncoder();
  const projectedBytes = bytes.encode(JSON.stringify(projected)).byteLength;
  assert.ok(projectedBytes > bytes.encode(JSON.stringify(expanded)).byteLength);
  assert.throws(
    () => interpretSummaryPublication("summary-v10", expanded, context, projectedBytes - 1),
    SummaryOutputValidationError,
  );
});

void test("v10 keeps complete extraction and bounds gaps without accepting an overflow key collision", () => {
  const independent = { ...manifest.claims[0]!, personKeys: [] };
  const clean = { ...manifest, people: [], claims: [independent] };
  const project = (researchTargets: unknown) =>
    interpretSummaryPublication("summary-v10", { ...draft, researchTargets }, context, 128_000)
      .researchTargets!;
  assert.deepEqual(project(clean), clean);
  const partial = project({
    ...clean,
    gaps: Array.from({ length: 20 }, (_, index) => `Gap ${index}`),
    claims: [
      ...Array.from({ length: 200 }, (_, index) => ({ ...independent, key: `r${index}` })),
      { key: "r1" },
    ],
  });
  assert.deepEqual(summaryResearchTargetsSchema.parse(partial), partial);
  assert.equal(partial.claims.length, 199);
  assert.equal(
    partial.claims.some((claim) => claim.key === "r1"),
    false,
  );
  assert.equal(partial.coverage, "incomplete");
  assert.equal(partial.gaps.length, 20);
  assert.ok(partial.gaps.some((gap) => gap.includes("duplicate keys")));
  assert.ok(partial.gaps.some((gap) => gap.includes("size limit")));
});

void test("target validation rejects fabricated quotations, people and subject references", () => {
  for (const mutate of [
    (value: typeof manifest) => {
      value.claims[0]!.citations[0]!.quote = "not present";
    },
    (value: typeof manifest) => {
      value.people[0]!.personId = personId;
    },
    (value: typeof manifest) => {
      value.claims[0]!.personKeys = ["missing"];
    },
    (value: typeof manifest) => {
      value.claims[0]!.key = "p1";
    },
  ]) {
    const input = structuredClone(manifest);
    mutate(input);
    assert.throws(() => projectSummaryResearchTargets(input, context));
  }
  assert.equal(
    summaryResearchTargetsSchema.safeParse({ ...manifest, coverage: "incomplete" }).success,
    false,
  );
  assert.equal(
    summaryResearchTargetsSchema.safeParse({
      ...manifest,
      coverage: "incomplete",
      gaps: ["Remaining claims exceed extraction capacity."],
    }).success,
    true,
  );
});

void test("unresolved subjects block a multi-person claim rather than guessing a primary", () => {
  const value = structuredClone(manifest);
  value.people.push({ key: "p2", name: "Known", personId, citations });
  value.claims[0]!.personKeys.push("p2");
  const result = groupSummaryResearchTargets(value);
  assert.equal(result.groups.size, 0);
  assert.deepEqual([...result.unresolved], ["r1"]);
});

void test("research identities require the matching canonical name and a literal cited anchor", () => {
  const snapshot = structuredClone(context);
  const ada = snapshot.people.find((person) => person.displayName === "Ada")!;
  const bryn = snapshot.people.find((person) => person.displayName === "Bryn")!;
  snapshot.passages[0]!.text = "Ada was born on a stated date.";
  // A narrator's assigned identity cannot substitute for the named subject.
  snapshot.passages[0]!.assignment = { kind: "person", personId: bryn.personId };
  const value = structuredClone(manifest);
  const support = [
    { evidenceId: snapshot.passages[0]!.evidenceId, quote: snapshot.passages[0]!.text },
  ];
  value.people = [{ key: "p1", name: "Ada", personId: ada.personId, citations: support }];
  value.claims[0]!.citations = support;
  assert.equal(projectSummaryResearchTargets(value, snapshot).people[0]!.personId, ada.personId);

  value.people[0]!.personId = bryn.personId;
  assert.throws(() => projectSummaryResearchTargets(value, snapshot));
  value.people[0]!.name = "Bryn";
  assert.throws(() => projectSummaryResearchTargets(value, snapshot));

  value.people[0] = { key: "p1", name: "Ada", personId: ada.personId, citations: support };
  snapshot.passages[0]!.text = "Adam was born on a stated date.";
  support[0]!.quote = snapshot.passages[0]!.text;
  assert.throws(() => projectSummaryResearchTargets(value, snapshot));

  snapshot.passages[0]!.text = "Ada was born on a stated date.";
  support[0]!.quote = snapshot.passages[0]!.text;
  bryn.displayName = "Ada";
  assert.throws(() => projectSummaryResearchTargets(value, snapshot));
  value.people[0].personId = null;
  assert.equal(projectSummaryResearchTargets(value, snapshot).people[0]!.personId, null);
});

void test("v9 retains mere mentions without claims and excludes session metadata in its guidance", () => {
  const value = structuredClone(manifest);
  value.claims = [];
  assert.deepEqual(projectSummaryResearchTargets(value, context).people, value.people);
  assert.deepEqual(projectSummaryResearchTargets(value, context).claims, []);
  const v9 = renderSummaryPrompt("summary-v9", context).system;
  assert.match(v9, /synthetic fixture or test disclaimers/);
  assert.match(v9, /Retain Chris in people with zero associated claims/);
  assert.match(v9, /birth date is externally checkable/);
  const v8 = renderSummaryPrompt("summary-v8", context).system;
  assert.doesNotMatch(v8, /synthetic fixture or test disclaimers|researchTargets/);
});

void test("admission planning retains overflow, secondary subjects and exact retry identity", () => {
  const value = structuredClone(manifest);
  value.people = [
    { key: "p1", name: "Primary", personId, citations },
    { key: "p2", name: "Secondary", personId: secondaryId, citations },
    {
      key: "p3",
      name: "Mention only",
      personId: "10000000-0000-4000-8000-000000000005",
      citations,
    },
  ];
  value.claims = Array.from({ length: 10 }, (_, index) => ({
    key: `r${index}`,
    statement: `Check factual assertion ${index}`,
    personKeys: ["p2", "p1"],
    citations,
  }));
  const source = {
    summary: { id: summaryId, noteId: context.source.noteId },
    reference: { snapshotId: context.snapshotId, profiles: [{ personId, revision: 2 }] },
    researchTargets: value,
  } as Parameters<typeof prepareSummaryResearchTargets>[1];
  const rows = prepareSummaryResearchTargets(workspaceId, source, null, new Map([[personId, 3]]));
  const assignments = rows.filter((row) => row.kind === "assignment");
  assert.equal(assignments.length, 2);
  assert.deepEqual(
    assignments.map((row) => row.targetKeys?.length),
    [8, 2],
  );
  for (const row of assignments) {
    assert.deepEqual(row.personIds, [personId, secondaryId]);
    assert.equal(row.status, "blocked");
    assert.equal(row.payload?.personId, personId);
    assert.equal(row.payload?.expectedProfileRevision, 2);
    assert.equal(row.payload?.expectedContactRevision, 3);
    assert.deepEqual(row.payload?.summaryOrigin?.targetKeys, row.targetKeys);
  }
  assert.equal(rows.find((row) => row.key === "person:p3")?.status, "no-checkable-claims");
  assert.deepEqual(
    rows,
    prepareSummaryResearchTargets(workspaceId, source, null, new Map([[personId, 3]])),
  );
  assert.notEqual(
    summaryResearchCommandId(workspaceId, summaryId, "assignment"),
    summaryResearchCommandId(workspaceId, secondaryId, "assignment"),
  );
});
