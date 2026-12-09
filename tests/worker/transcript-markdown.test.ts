import assert from "node:assert/strict";
import { test } from "node:test";

import type { CorrectedTurn } from "../../src/contracts/transcript-corrections";
import {
  createTranscriptMarkdown,
  transcriptSpeaker,
  transcriptTimestamp,
} from "../../src/lib/transcript";
import { groupTranscriptPassages } from "../../src/lib/transcript-passages";

function turn(id: string, overrides: Partial<CorrectedTurn> = {}): CorrectedTurn {
  return {
    id,
    runId: "run",
    recordingId: "recording",
    sequence: 0,
    sourceUtteranceId: id,
    orderKey: "",
    parentId: null,
    revision: 1,
    attributionRevision: 1,
    assignment: { kind: "unassigned" },
    assignmentSource: "unassigned",
    personName: null,
    reviewState: "unreviewed",
    providerScore: null,
    sampleSuitability: "not_evaluated",
    speakerLabel: "SPEAKER_00",
    text: id,
    startSeconds: 0,
    endSeconds: 12,
    originalText: id,
    originalStartSeconds: 0,
    originalEndSeconds: 12,
    ...overrides,
  };
}

void test("timestamps retain minute formatting below an hour and show hours without rounding", () => {
  for (const [seconds, expected] of [
    [0, "0:00"],
    [12.99, "0:12"],
    [60, "1:00"],
    [3599.99, "59:59"],
    [3600, "1:00:00"],
    [3661.9, "1:01:01"],
    [7200, "2:00:00"],
  ] as const) {
    assert.equal(transcriptTimestamp(seconds), expected);
  }
});

void test("speaker names match the editor's effective assignment", () => {
  assert.equal(transcriptSpeaker(turn("a")), "Speaker 1");
  assert.equal(transcriptSpeaker(turn("a", { speakerLabel: "speaker_009" })), "Speaker 10");
  assert.equal(transcriptSpeaker(turn("a", { speakerLabel: "Host" })), "Host");
  assert.equal(
    transcriptSpeaker(turn("a", { assignment: { kind: "unknown" }, personName: "Ignored" })),
    "Unknown speaker",
  );
  assert.equal(
    transcriptSpeaker(
      turn("a", { assignment: { kind: "person", personId: "person" }, personName: "Zoë 李" }),
    ),
    "Zoë 李",
  );
  assert.equal(
    transcriptSpeaker(turn("a", { assignment: { kind: "person", personId: "person" } })),
    "Speaker",
  );
});

void test("download groups across page seams exactly like the editor, preserving source order", () => {
  const person = {
    assignment: { kind: "person", personId: "person" },
    personName: "Zoë",
  } as const;
  const firstPage = [
    turn("a", { text: "First sentence.", endSeconds: 8 }),
    turn("b", { text: "Before the page seam.", startSeconds: 8, endSeconds: 10, ...person }),
  ];
  const secondPage = [
    turn("c", {
      text: "After the page seam.",
      startSeconds: 10,
      endSeconds: 18,
      speakerLabel: "SPEAKER_02",
      ...person,
    }),
    turn("d", {
      text: "Unidentified.",
      startSeconds: 18,
      endSeconds: 20,
      assignment: { kind: "unknown" },
    }),
    turn("e", {
      text: "Still unidentified.",
      startSeconds: 19,
      endSeconds: 19.5,
      speakerLabel: "SPEAKER_04",
      assignment: { kind: "unknown" },
    }),
    turn("f", { text: "Another run.", runId: "other", startSeconds: 20, endSeconds: 22 }),
    turn("g", {
      text: "Another recording.",
      runId: "other",
      recordingId: "other",
      startSeconds: 22,
      endSeconds: 24,
    }),
  ];
  const turns = [...firstPage, ...secondPage];
  const before = structuredClone(turns);
  const { markdown, filename } = createTranscriptMarkdown({ title: "Project check-in", turns });
  assert.equal(filename, "Project check-in - transcript.md");
  assert.equal(
    markdown,
    [
      "# Project check-in — Transcript",
      "**0:00–0:08 · Speaker 1**\n\nFirst sentence.",
      "**0:08–0:18 · Zoë**\n\nBefore the page seam. After the page seam.",
      "**0:18–0:20 · Unknown speaker**\n\nUnidentified. Still unidentified.",
      "**0:20–0:22 · Speaker 1**\n\nAnother run.",
      "**0:22–0:24 · Speaker 1**\n\nAnother recording.",
    ].join("\n\n") + "\n",
  );
  assert.equal(markdown.match(/^\*\*/gm)?.length, groupTranscriptPassages(turns).length);
  assert.deepEqual(turns, before);
});

void test("literal Markdown and HTML stay text while ordinary punctuation and newlines stay readable", () => {
  const text = [
    'Zoë said: "It costs $3.50 - not $4!" R&D (v2) uses C++.',
    "*emphasis* **bold** _name_ `code` ~~strike~~ [link](https://example.com) ![image](x)",
    '<script>alert("hello")</script> &amp; &#60; <https://example.com>',
    "C:\\notes\\file.md",
    "# heading",
    "> quote",
    "- bullet",
    "+ bullet",
    "1. ordered",
    "2) ordered",
    "---",
    "===",
    "a | b",
    "    indented text",
    "\ttabbed text",
    "",
    "日本語 — finished.",
  ].join("\n");
  const { markdown } = createTranscriptMarkdown({ title: "Words", turns: [turn("a", { text })] });
  assert.equal(
    markdown,
    "# Words — Transcript\n\n**0:00–0:12 · Speaker 1**\n\n" +
      [
        'Zoë said: "It costs $3.50 - not $4!" R&D (v2) uses C++.',
        "\\*emphasis\\* \\*\\*bold\\*\\* \\_name\\_ \\`code\\` \\~\\~strike\\~\\~ \\[link\\](https://example.com) !\\[image\\](x)",
        '\\<script\\>alert("hello")\\</script\\> &amp;amp; &amp;#60; \\<https://example.com\\>',
        "C:\\\\notes\\\\file.md",
        "\\# heading",
        "\\> quote",
        "\\- bullet",
        "\\+ bullet",
        "1\\. ordered",
        "2\\) ordered",
        "\\---",
        "\\===",
        "a \\| b",
        "&#32;&#32;&#32;&#32;indented text",
        "&#9;tabbed text",
        "",
        "日本語 — finished.",
      ].join("\n") +
      "\n",
  );
});

void test("titles and speaker labels cannot introduce extra blocks or inline markup", () => {
  const { markdown } = createTranscriptMarkdown({
    title: "Review *notes*\n# Injected <img>",
    turns: [
      turn("a", {
        startSeconds: 3600,
        endSeconds: 3661,
        assignment: { kind: "person", personId: "person" },
        personName: "**Zoë**\n<script> ",
      }),
    ],
  });
  assert.equal(
    markdown,
    "# Review \\*notes\\*&#10;# Injected \\<img\\> — Transcript\n\n" +
      "**1:00:00–1:01:01 · \\*\\*Zoë\\*\\*&#10;\\<script\\>&#32;**\n\na\n",
  );
});

void test("filenames are human-readable, bounded, and safe across filesystem conventions", () => {
  for (const [title, filename] of [
    ["", "Untitled note - transcript.md"],
    [" \n\t ", "Untitled note - transcript.md"],
    ["../..\\", "Untitled note - transcript.md"],
    ["../../private\\note: draft?*. ", "private note draft - transcript.md"],
    ["Hello\u0000\u007f\u009fworld", "Hello world - transcript.md"],
    ["CON", "_CON - transcript.md"],
    ["aux.txt", "_aux.txt - transcript.md"],
    ["LPT1", "_LPT1 - transcript.md"],
    ["COM¹", "_COM¹ - transcript.md"],
    ["Résumé — 李's check-in. v2", "Résumé — 李's check-in. v2 - transcript.md"],
  ] as const) {
    assert.equal(createTranscriptMarkdown({ title, turns: [] }).filename, filename);
  }
  const { filename } = createTranscriptMarkdown({ title: "🎙️".repeat(100), turns: [] });
  assert.ok(new TextEncoder().encode(filename).length <= 196);
  assert.equal(filename.isWellFormed(), true);
  assert.match(filename, / - transcript\.md$/);
  assert.equal(
    createTranscriptMarkdown({ title: "", turns: [] }).markdown,
    "# Untitled note — Transcript\n",
  );
});
