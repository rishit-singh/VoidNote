import type { CorrectedTurn } from "../../contracts/transcript-corrections";
import { groupTranscriptPassages } from "../transcript-passages";
import { transcriptSpeaker, transcriptTimestamp } from "./presentation";

const UNTITLED_NOTE = "Untitled note";
const MAX_FILENAME_TITLE_BYTES = 180;

function escapeInline(value: string): string {
  return value
    .replace(/&(?=(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]*);)/gi, "&amp;")
    .replace(/[\\`*_[\]<>|~]/g, "\\$&");
}

function whitespaceEntities(value: string): string {
  return Array.from(value, (character) => `&#${character.charCodeAt(0)};`).join("");
}

function escapeLabel(value: string): string {
  // Labels occupy a single Markdown heading/strong span even when their source has newlines.
  return escapeInline(value)
    .replace(/[\r\n]/g, whitespaceEntities)
    .replace(/[ \t]+$/g, whitespaceEntities);
}

function escapeParagraph(value: string): string {
  // Preserve indentation as text instead of creating code blocks or nested lists.
  return escapeInline(value)
    .replace(/^(#{1,6})(?=[ \t\r]|$)/gm, "\\$1")
    .replace(/^([+-])(?=[ \t\r]|$)/gm, "\\$1")
    .replace(/^(\d{1,9})([.)])(?=[ \t\r]|$)/gm, "$1\\$2")
    .replace(/^([-=])(?=[-= \t]*\r?$)/gm, "\\$1")
    .replace(/^[ \t]+/gm, whitespaceEntities);
}

function transcriptFilename(title: string): string {
  let safeTitle = title
    .replace(/[<>:"/\\|?*\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/^[. ]+|[. ]+$/g, "");
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(safeTitle)) {
    safeTitle = `_${safeTitle}`;
  }

  // Bound UTF-8 bytes, not UTF-16 units, without splitting a Unicode code point.
  const encoder = new TextEncoder();
  let bounded = "";
  let bytes = 0;
  for (const character of safeTitle) {
    bytes += encoder.encode(character).length;
    if (bytes > MAX_FILENAME_TITLE_BYTES) break;
    bounded += character;
  }
  return `${bounded.replace(/[. ]+$/g, "") || UNTITLED_NOTE} - transcript.md`;
}

export function createTranscriptMarkdown({
  title,
  turns,
}: {
  title: string;
  turns: readonly CorrectedTurn[];
}): { filename: string; markdown: string } {
  const displayTitle = title.trim() || UNTITLED_NOTE;
  const sections = [`# ${escapeLabel(displayTitle)} — Transcript`];
  for (const passage of groupTranscriptPassages(turns)) {
    const firstTurn = passage.turns[0]!;
    const label = `${transcriptTimestamp(passage.startSeconds)}–${transcriptTimestamp(passage.endSeconds)} · ${transcriptSpeaker(firstTurn)}`;
    sections.push(`**${escapeLabel(label)}**\n\n${escapeParagraph(passage.text)}`);
  }
  return {
    filename: transcriptFilename(displayTitle),
    markdown: `${sections.join("\n\n")}\n`,
  };
}
