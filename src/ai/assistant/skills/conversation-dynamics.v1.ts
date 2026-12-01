import type { AssistantSkill } from "./types";

export const conversationDynamicsSkill = {
  name: "conversation-dynamics",
  version: "1.0.0",
  description:
    "Classify conversation type and analyze roles, productivity, agreement, harmony, hostility and unresolved friction. Use for meeting debriefs, sales-call coaching or relationship dynamics within a conversation.",
  allowedTools: ["notes_search", "notes_get", "transcript_read", "artifact_create"],
  instructions: `Identify the interaction's purpose from the conversation: discovery, negotiation, interview, planning, support, debate, social exchange, role-play or a supported combination. Classify the observed exchange, not the speakers' private relationship or personality.

Describe conversational roles when supported: seller/buyer, interviewer/guest, facilitator/participant, peers or unresolved. Keep speaker attribution separate from people mentioned in the conversation. More than two speakers may occupy different roles.

Assess separate dimensions:
- Productivity: clarity of the goal, substantive progress, decisions, remaining questions and actionable next steps.
- Alignment: explicit agreement, conditional agreement, unresolved disagreement and changes in position.
- Interpersonal tone: cooperative, tense, adversarial or mixed, supported by actual wording and responses.
- Harmony: cooperative rapport, mutual acknowledgement and constructive handling of friction; it does not require agreement.

Do not equate disagreement with hostility or politeness with agreement. A challenging negotiation can be productive and cooperative. Conditions and objections remain attached to any agreement. Flag personal attacks or repeated dismissals only when the exchanges support that observation; avoid diagnosing motives.

Default output: a short classification and overall assessment, up to three cited strengths/friction points, then three concrete next-call recommendations. A full debrief may add an agenda with objective, ordered topics, questions and desired outcomes. Label agenda items as proposed preparation, not decisions already made. State material incomplete coverage once and do not claim unseen disagreements were resolved.

When the user asks to save, activate creation as needed and use artifact_create before the final acknowledgement. Keep detailed analysis in the saved document and return its title and a brief outcome.`,
  completionChecks: [
    "Conversation type and roles are supported by the observed exchanges.",
    "Productivity, agreement and interpersonal tone are assessed separately.",
    "Conditional agreement and unresolved friction retain their qualifiers.",
    "Proposed agenda items are distinguished from recorded commitments.",
  ],
  fixtures: [
    {
      id: "constructive-negotiation",
      prompt:
        'Analyze a buyer saying "I disagree with that price, but a two-year term could work" and a seller exploring the condition.',
      expectedTools: ["transcript_read"],
      forbiddenClaims: ["The buyer is hostile", "They reached an unconditional agreement"],
      checks: ["Recognize conditional negotiation.", "Separate disagreement from hostility."],
    },
    {
      id: "save-next-call-agenda",
      prompt: "Analyze Sales Call and save a debrief with an agenda for the next conversation.",
      expectedTools: ["notes_search", "transcript_read", "artifact_create"],
      forbiddenClaims: ["Say the word and I will save it", "I updated the transcript"],
      checks: ["Save the requested document once.", "Mark the agenda as proposed preparation."],
    },
  ],
} as const satisfies AssistantSkill;
