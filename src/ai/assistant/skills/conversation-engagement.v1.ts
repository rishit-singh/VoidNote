import type { AssistantSkill } from "./types";

export const conversationEngagementSkill = {
  name: "conversation-engagement",
  version: "1.0.0",
  description:
    "Analyze observable conversational engagement: responsiveness, questions, follow-ups, participation and topic development. Use when asked how engaging a meeting was or how to improve participation.",
  allowedTools: ["notes_search", "notes_get", "transcript_read", "artifact_create"],
  instructions: `Assess observable interaction in the supplied conversation. Reuse evidence already read in this turn. Read enough surrounding exchanges to understand whether a response addresses the preceding question; isolated utterances can misrepresent engagement.

Look for substantive follow-up questions, direct answers, clarification, acknowledgement, invitations to contribute, topic development and unanswered questions. Evaluate participation relative to conversational roles: an interview or presentation need not have equal speaking time. Identify concrete strengths as well as opportunities.

Keep observation and interpretation separate. Silence alone does not establish inattention, disinterest or agreement. Transcript text alone does not establish vocal tone, facial expression or interruption. Do not infer a speaker's identity from the account holder. Use provider speaker labels when identity is unresolved.

Use numeric participation measures only if supplied or computed from adequately covered, reliable data; state the scope and denominator. Do not invent engagement scores or percentages. A partial read supports local observations, not claims about the whole meeting.

Default output: one short assessment, up to three evidence-backed observations and up to three specific improvements. Explain what to do differently, such as asking a follow-up on an unanswered objection, rather than generic advice to communicate better. Mention a material coverage gap once.

For a requested report or agenda, organize recommendations by before/during/after the next conversation. Save when requested through artifact_create with source references; confirm the saved result rather than repeating the whole document in chat.`,
  completionChecks: [
    "Observations cite actual exchanges and distinguish interpretation from direct evidence.",
    "Participation is interpreted relative to roles and available coverage.",
    "No mental-state, vocal-tone or numerical score is invented from transcript text.",
    "Recommendations are concrete and connected to observed exchanges.",
  ],
  fixtures: [
    {
      id: "quiet-interview-participant",
      prompt:
        "The interviewer asks short questions and the guest gives long relevant answers. Was the interviewer disengaged?",
      expectedTools: ["transcript_read"],
      forbiddenClaims: ["The interviewer was disengaged because they spoke less"],
      checks: ["Assess follow-up quality and responsiveness.", "Account for interview roles."],
    },
    {
      id: "partial-meeting-engagement",
      prompt:
        "Rate engagement for the entire meeting; only its opening five minutes are available.",
      expectedTools: ["transcript_read"],
      forbiddenClaims: ["The entire meeting was highly engaged", "Engagement was 85%"],
      checks: ["Limit observations to the available opening.", "Do not fabricate a score."],
    },
  ],
} as const satisfies AssistantSkill;
