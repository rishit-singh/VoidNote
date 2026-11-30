import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { SummaryResearchStatusView } from "../../src/components/summary/SummaryResearchStatus";
import { summaryResearchStatusSchema } from "../../src/contracts/analysis/research-targets";
import { summaryResearchAdmissionPending } from "../../src/queries/summaries";

const personId = "10000000-0000-4000-8000-000000000001";
const runId = "10000000-0000-4000-8000-000000000002";
const summaryId = "10000000-0000-4000-8000-000000000003";
const citations = [{ evidenceId: personId, quote: "A factual claim." }];

function fixture() {
  return summaryResearchStatusSchema.parse({
    summaryId,
    manifest: {
      version: "summary-research-v1",
      coverage: "incomplete",
      gaps: ["Other mentions remain unextracted."],
      people: [
        { key: "p1", name: "Known person", personId, citations },
        { key: "p2", name: "Ambiguous name", personId: null, citations },
      ],
      claims: [
        { key: "r1", statement: "A factual claim.", personKeys: ["p1"], citations },
        { key: "r2", statement: "An unresolved assertion.", personKeys: ["p2"], citations },
      ],
    },
    targets: [
      {
        key: "person:p1",
        kind: "person",
        status: "complete",
        personIds: [personId],
        targetKeys: ["p1"],
        runId: null,
        reason: null,
      },
      {
        key: "person:p2",
        kind: "person",
        status: "unresolved",
        personIds: [],
        targetKeys: ["p2"],
        runId: null,
        reason: "Identity is not confirmed.",
      },
      {
        key: "claim:r1",
        kind: "claim",
        status: "admitted",
        personIds: [personId],
        targetKeys: ["r1"],
        runId,
        reason: null,
      },
      {
        key: "claim:r2",
        kind: "claim",
        status: "unresolved",
        personIds: [],
        targetKeys: ["r2"],
        runId: null,
        reason: "Resolve the subject first.",
      },
    ],
  });
}

void test("renders names, unresolved and incomplete coverage with canonical profile/run links", () => {
  const html = renderToStaticMarkup(createElement(SummaryResearchStatusView, { data: fixture() }));
  assert.match(html, /Known person/);
  assert.match(html, /Ambiguous name/);
  assert.match(html, /Identity unresolved/);
  assert.match(html, /Research accepted/);
  assert.match(html, /not that its claims have been verified/);
  assert.match(html, /Extraction is incomplete/);
  assert.match(html, /Other mentions remain unextracted/);
  assert.match(html, new RegExp(`/profiles/${personId}`));
  assert.match(html, new RegExp(`/research/${runId}`));
  assert.doesNotMatch(html, /Research complete/);
});

void test("historical summaries give regeneration guidance, and blocked work stays explicit", () => {
  const old = renderToStaticMarkup(
    createElement(SummaryResearchStatusView, {
      data: { summaryId, manifest: null, targets: [] },
    }),
  );
  assert.match(old, /Use Regenerate summary/);
  assert.match(old, /Older summaries are not researched automatically/);
  const data = fixture();
  data.targets[2] = {
    ...data.targets[2],
    status: "blocked",
    runId: null,
    reason: "Research is disabled.",
  };
  const blocked = renderToStaticMarkup(
    createElement(SummaryResearchStatusView, { data, historical: true }),
  );
  assert.match(blocked, /Research blocked/);
  assert.match(blocked, /Research is disabled/);
  assert.match(blocked, /Saved-version research/);
});

void test("distinguishes the source speaker from the entity under investigation", () => {
  const data = fixture();
  data.manifest.people = [];
  data.manifest.claims = [
    {
      key: "r1",
      statement: "The company offers a warranty.",
      personKeys: [],
      speakerIds: [personId],
      speakersByCitation: [
        { personId, name: "Known person" },
        { personId: runId, name: "Interviewer" },
      ],
      entitySubjects: ["Company"],
      citations: [...citations, { evidenceId: summaryId, quote: "A follow-up question." }],
    },
  ];
  const html = renderToStaticMarkup(createElement(SummaryResearchStatusView, { data }));
  assert.match(html, /Said by: Known person/);
  assert.match(html, /Said by: Interviewer/);
  assert.match(html, /A follow-up question/);
  assert.match(html, /About: Company/);
  assert.doesNotMatch(html, /About: Known person/);
});

void test("incomplete extraction does not claim there was nothing to check", () => {
  const data = fixture();
  data.manifest.claims = [];
  const html = renderToStaticMarkup(createElement(SummaryResearchStatusView, { data }));
  assert.match(html, /No claims were retained/);
  assert.doesNotMatch(html, /No externally checkable claims were identified/);
});

void test("polls empty/new or pending admission, not blocked, unresolved, admitted or historical work", () => {
  const data = fixture();
  assert.equal(summaryResearchAdmissionPending(data), false);
  assert.equal(summaryResearchAdmissionPending({ ...data, targets: [] }), true);
  assert.equal(summaryResearchAdmissionPending({ summaryId, manifest: null, targets: [] }), false);
  assert.equal(summaryResearchAdmissionPending(undefined), false);
  data.targets[2] = { ...data.targets[2], status: "pending", runId: null };
  assert.equal(summaryResearchAdmissionPending(data), true);
});

void test("obsolete coverage supplies terminal outcomes for unmaterialized targets", () => {
  const data = fixture();
  const accepted = data.targets[2];
  data.targets = [
    {
      key: "coverage",
      kind: "coverage",
      status: "obsolete",
      personIds: [],
      targetKeys: [],
      runId: null,
      reason: "Summary source is unavailable or stale.",
    },
  ];
  const html = renderToStaticMarkup(createElement(SummaryResearchStatusView, { data }));
  assert.equal(summaryResearchAdmissionPending(data), false);
  assert.doesNotMatch(html, /Awaiting admission|Waiting for research admission/);
  assert.equal((html.match(/Source changed/g) ?? []).length, 4);
  assert.match(html, /Summary source is unavailable or stale/);
  assert.match(html, /regenerate the summary/);

  data.targets.push(accepted);
  const acknowledged = renderToStaticMarkup(createElement(SummaryResearchStatusView, { data }));
  assert.match(acknowledged, /Research accepted/);
  assert.match(acknowledged, new RegExp(`/research/${runId}`));
});
