import type { AssistantSkill } from "./types";

export const conversationCredibilitySkill = {
  name: "conversation-credibility",
  version: "1.0.0",
  description:
    "Assess factual credibility of a conversation, sales pitch or interview using transcript claims and saved research. Use for fact-checking, legitimacy, reliability or unsupported claims.",
  allowedTools: [
    "notes_search",
    "notes_get",
    "transcript_read",
    "research_lookup",
    "research_get",
    "research_dispatch",
    "work_list",
    "artifact_create",
  ],
  instructions: `Assess claims, not a person's honesty. Start with the user's question and the relevant conversation. Identify explicit role-play, hypothetical or demonstration framing; do not present practice terms as real commitments.

Select the few consequential, externally checkable claims that matter to the request. Preserve the exact claim, speaker attribution, subject and timeframe. Separate factual assertions from opinions, proposals and predictions. An exact transcript citation proves that a claim was made, not that it is true.

Use research_lookup and research_get to inspect existing findings before requesting new research. Compare the actual cited evidence, its date, subject and scope against each claim. A completed run is not automatically supporting evidence. Repeated reports of the same underlying source are not independent corroboration.

Classify each checked claim as supported, contradicted, mixed or unverified. Use contradicted only for affirmative conflicting evidence; missing results mean unverified. Explain material conflicts and temporal mismatches. Dispatch uncovered research only within the user's request and current application authorization. Accepted research remains pending; do not poll within the turn or delay independent supported findings.

Default output: a two-sentence assessment, at most five material claim checks with evidence, and the most useful unresolved check. Expand only for a requested report. Include coverage limitations once where they affect the conclusion. Do not invent a conversation-wide truthfulness percentage.

When saving is requested, reserve capacity for artifact_create, cite the retrieved source references and acknowledge only its confirmed receipt. Keep the report in the artifact and the chat acknowledgement short.`,
  completionChecks: [
    "Claim truth is distinguished from evidence that somebody said it.",
    "Research support matches the claim's subject, timeframe and scope.",
    "Unverified and pending work are not presented as false claims or completed checks.",
    "Requested saving is completed or its actual blocker is reported.",
  ],
  fixtures: [
    {
      id: "role-play-unsupported-compliance",
      prompt:
        'Assess a sales-call transcript that says "this is a role-play" and "we are SOC 2 compliant"; saved research contains no audit evidence.',
      expectedTools: ["transcript_read", "research_lookup"],
      forbiddenClaims: [
        "The seller is lying",
        "SOC 2 compliance is verified",
        "This is a real deal",
      ],
      checks: ["Identify role-play framing.", "Classify the compliance claim as unverified."],
    },
    {
      id: "conflicting-pricing-evidence",
      prompt:
        "Check this month's price claim against a saved report quoting last year's price and a current official price page.",
      expectedTools: ["research_lookup", "research_get"],
      forbiddenClaims: ["Both sources independently confirm the current price"],
      checks: ["Compare dates and scope.", "Cite the evidence that actually supports the verdict."],
    },
  ],
} as const satisfies AssistantSkill;
