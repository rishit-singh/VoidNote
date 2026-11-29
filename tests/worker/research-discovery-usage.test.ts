import assert from "node:assert/strict";
import { test } from "node:test";

import { createFirecrawlResearchDiscovery } from "../../src/ai/research/firecrawl";
import { searchResearchCandidates } from "../../src/ai/research/runs/discovery";
import { researchPolicySchema } from "../../src/config/research";

const policy = researchPolicySchema.parse({
  version: "research-v1",
  promptVersion: "research-extract-v2",
  provider: "workers-ai",
  model: "test-model",
  sourceProvider: "firecrawl",
});

void test("discovery preserves reported usage without an allowance or unit estimate", async () => {
  for (const creditsUsed of [undefined, 0, 101]) {
    let calls = 0;
    const result = await searchResearchCandidates({
      query: "program launch",
      policy,
      apiKey: "test-key",
      signal: AbortSignal.timeout(1000),
      fetcher: () => {
        calls++;
        return Promise.resolve(
          Response.json({
            success: true,
            creditsUsed,
            data: {
              web: [{ url: "https://example.org/launch", title: "Program launch" }],
            },
          }),
        );
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.creditsUsed, creditsUsed ?? null);
    assert.equal(result.candidates[0]?.url, "https://example.org/launch");
  }
});

void test("legacy estimates do not reject a provider usage receipt", async () => {
  const result = await searchResearchCandidates({
    query: "program launch",
    policy: { ...policy, searchUnitBound: 1 },
    apiKey: "test-key",
    signal: AbortSignal.timeout(1000),
    fetcher: () =>
      Promise.resolve(Response.json({ success: true, creditsUsed: 7, data: { web: [] } })),
  });
  assert.equal(result.creditsUsed, 7);
});

void test("non-success discovery responses report bounded HTTP evidence", async () => {
  const diagnostics: unknown[][] = [];
  const originalError = console.error;
  console.error = (...values: unknown[]) => diagnostics.push(values);

  try {
    await assert.rejects(
      searchResearchCandidates({
        query: "program launch",
        policy,
        apiKey: "test-key",
        signal: AbortSignal.timeout(1000),
        fetcher: () =>
          Promise.resolve(
            new Response("private provider response", {
              status: 429,
              headers: { "x-request-id": "firecrawl-429" },
            }),
          ),
      }),
      /Research discovery request failed/,
    );
  } finally {
    console.error = originalError;
  }

  const record = diagnostics[0]?.[1] as Record<string, unknown>;
  assert.equal(record?.stage, "http_response");
  assert.equal(record?.httpStatus, 429);
  assert.equal(record?.providerRequestId, "firecrawl-429");
  assert.equal(JSON.stringify(record).includes("private provider response"), false);
});

void test("full-page discovery retains unknown and above-estimate credits", async () => {
  for (const creditsUsed of [undefined, 0, 101]) {
    const provider = createFirecrawlResearchDiscovery({
      apiKey: "test-key",
      canExecute: () => true,
      fetcher: () =>
        Promise.resolve(
          Response.json({
            success: true,
            creditsUsed,
            data: {
              web: [
                { url: "https://example.org/launch", markdown: "The program launched in 2026." },
              ],
            },
          }),
        ),
    });
    const result = await provider.discover(
      {
        person: {
          id: "test-person",
          revision: 1,
          displayName: "Ada",
          description: "",
          professional: { revision: 0, organization: "", role: "", links: [] },
        },
        facts: [{ key: "role", question: "What is the role?" }],
      },
      { ...policy, searchUnitBound: 1 },
      AbortSignal.timeout(1000),
    );
    assert.equal(result.creditsUsed, creditsUsed ?? null);
    assert.equal(result.sources[0]?.text, "The program launched in 2026.");
  }
});
