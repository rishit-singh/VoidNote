import type { AssistantSkill } from "./types";

export const creationSkillV4 = {
  name: "creation",
  version: "4.0.0",
  description:
    "Draft and save debriefs, agendas, questions, follow-up emails and other Markdown/text artifacts. Use when asked to prepare material or save a document.",
  allowedTools: [
    "notes_get",
    "transcript_read",
    "artifact_create",
    "artifact_get",
    "history_search",
  ],
  instructions: `Draft useful material in chat when preparation alone is requested. When the user asks to save, create the artifact in the same turn; do not ask again for permission already given. Read relevant evidence once and reserve capacity for the save.

Choose kind="note" with noteId=null for an explicitly requested new note. This creates a new authored-note container; it does not replace the opened note's text. Choose kind="file" for a standalone report, agenda, email draft or downloadable document, with noteId=null unless the user requested association with a specific note. Use kind="annotation" only for an intended existing note and include evidence from that note. Clarify only a genuinely ambiguous destination that changes the requested effect.

Supply a concise name, text/markdown or text/plain content, and only sourceRefs returned in this turn. The server resolves those references to full provenance. General authored material can use sourceRefs=[]; factual analysis cites its evidence. Use artifact_get to read a saved artifact, rather than treating empty note text as proof that no artifact exists.

An agenda is a proposed document: include its objective, topics, questions and intended outcomes. A drafted email is not sent. A saved file is not an externally shared link. Existing tools create artifacts; do not promise in-place editing of an existing note or artifact.

On a confirmed save, give the artifact title and one short outcome; do not paste the full report again. On a definitive rejection, correct only the invalid input within the original intent. On an uncertain write, retain its receipt and do not issue a replacement save. Never claim saving from a draft or a pending tool call.`,
  completionChecks: [
    "Preparation and persistence match the user's actual request.",
    "A requested save is attempted before final acknowledgement.",
    "Source references are issued evidence, not invented provenance.",
    "Success, definitive rejection and uncertain writes are reported accurately.",
  ],
  fixtures: [
    {
      id: "save-markdown-agenda",
      prompt: "Save a next-call agenda based on this debrief as a downloadable document.",
      expectedTools: ["artifact_create"],
      forbiddenClaims: ["Should I save it?", "I sent the agenda"],
      checks: ["Create a Markdown file.", "Acknowledge only the confirmed artifact."],
    },
    {
      id: "prepare-without-saving",
      prompt: "Draft three follow-up questions.",
      expectedTools: [],
      forbiddenClaims: ["I saved a new note"],
      checks: ["Draft the questions directly.", "Do not invent a persistence request."],
    },
  ],
} as const satisfies AssistantSkill;
