import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

import { projectSummaryResearchTargets } from "../../src/ai/summary/draft";
import {
  interpretSummaryOutput,
  interpretSummaryResearchTargets,
  summaryModelOutputSchema,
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

void test("v9 projects the identical concise Summary and retains research separately", () => {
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
  const current = { ...draft, researchTargets: manifest };
  assert.deepEqual(
    interpretSummaryOutput("summary-v9", current, context),
    interpretSummaryOutput("summary-v8", draft, context),
  );
  assert.deepEqual(interpretSummaryResearchTargets("summary-v9", current, context), manifest);
  assert.equal(interpretSummaryResearchTargets("summary-v8", draft, context), null);
  assert.equal(summaryModelOutputSchema("summary-v8").safeParse(current).success, false);
  assert.ok(
    z.toJSONSchema(summaryModelOutputSchema("summary-v9")).required?.includes("researchTargets"),
  );
  assert.match(renderSummaryPrompt("summary-v9", context).user, /Maximum combined/);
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
