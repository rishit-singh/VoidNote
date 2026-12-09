import assert from "node:assert/strict";
import { test } from "node:test";

import { readAssistantPolicy } from "../../src/config/assistant";
import { readResearchPolicy } from "../../src/config/research";
import { readSummaryPolicy } from "../../src/config/summary";
import {
  readConversationSummaryPolicy,
  requireConversationSummaryPolicy,
} from "../../src/config/conversation-summary";
import { isConnectorAvailable, readConnectorPolicy } from "../../src/config/connectors";

void test("enabled model features require no allowance or price configuration", () => {
  const model = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
  const policies = [
    readAssistantPolicy({ ASSISTANT_ENABLED: "true", ASSISTANT_MODEL: model }),
    readResearchPolicy({ RESEARCH_ENABLED: "true", RESEARCH_MODEL: model }),
    readSummaryPolicy({ SUMMARY_ENABLED: "true", SUMMARY_MODEL: model }),
    readConversationSummaryPolicy({
      CONVERSATION_SUMMARY_ENABLED: "true",
      CONVERSATION_SUMMARY_MODEL: model,
    }),
  ];
  for (const policy of policies) {
    assert.ok(policy);
    assert.equal(policy.model, model);
    assert.equal(policy.budgetId, undefined);
    assert.equal("rateVersionId" in policy ? policy.rateVersionId : undefined, undefined);
  }
  const historical = {
    ...policies[3]!,
    budgetId: "00000000-0000-4000-8000-000000000001",
    rateVersionId: "00000000-0000-4000-8000-000000000002",
  };
  const pinned = readConversationSummaryPolicy({
    CONVERSATION_SUMMARY_ENABLED: "true",
    CONVERSATION_SUMMARY_MODEL: model,
  })!;
  requireConversationSummaryPolicy(
    { CONVERSATION_SUMMARY_ENABLED: "true", CONVERSATION_SUMMARY_MODEL: model },
    { ...pinned, budgetId: historical.budgetId, rateVersionId: historical.rateVersionId },
  );
});

void test("external services require credentials and feature configuration, not credits", () => {
  const research = {
    RESEARCH_ENABLED: "true",
    RESEARCH_MODEL: "@cf/fixture/model",
    RESEARCH_DISCOVERY_ENABLED: "true",
  };
  assert.equal(readResearchPolicy(research)?.sourceProvider, "direct");
  assert.equal(
    readResearchPolicy({ ...research, FIRECRAWL_API_KEY: "fixture" })?.sourceProvider,
    "firecrawl",
  );
  const connector = {
    COMPOSIO_ENABLED: "true",
    COMPOSIO_API_KEY: "fixture",
    COMPOSIO_SLACK_AUTH_CONFIG_ID: "fixture",
    COMPOSIO_SLACK_TOOL_VERSION: "20261128_01",
  };
  assert.equal(isConnectorAvailable(readConnectorPolicy(connector)), true);
  assert.equal(
    isConnectorAvailable(readConnectorPolicy({ ...connector, COMPOSIO_API_KEY: "" })),
    false,
  );
  assert.throws(() => readAssistantPolicy({ ASSISTANT_ENABLED: "true" }), /ASSISTANT_MODEL/);
  assert.equal(readAssistantPolicy({ ASSISTANT_MODEL: "@cf/fixture/model" }), null);
});
