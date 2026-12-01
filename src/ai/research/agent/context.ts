import type { LanguageModelMiddleware } from "ai";

import {
  RESEARCH_CONTEXT_CAPACITY_ERROR_CODE,
  type ResearchRunPolicy,
} from "../../../config/research-runs";
import { type CitationWindow, citationWindows } from "./citation-references";

type ModelParams = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];

// Conservative byte-based admission, not a tokenizer estimate. Include framing
// headroom and keep the same bound at the application admission boundary.
const MODEL_FRAMING_TOKEN_BOUND = 2048;

export const RESEARCH_FINAL_ANSWER_TOOL = "think_final_answer";

function contextCapacityError(detail: string): Error {
  return new Error(`${RESEARCH_CONTEXT_CAPACITY_ERROR_CODE}: ${detail}`);
}

export function researchModelInputBound(params: ModelParams): number {
  return new TextEncoder().encode(JSON.stringify(params)).byteLength + MODEL_FRAMING_TOKEN_BOUND;
}

type ReferenceProjection = { runId: string; windows: CitationWindow[] };

function projectEvidence(
  value: unknown,
  maximumCharacters: number,
  references?: ReferenceProjection,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => projectEvidence(item, maximumCharacters, references));
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  const record = value as Record<string, unknown>;

  if (
    record.ok !== true ||
    typeof record.text !== "string" ||
    typeof record.startOffset !== "number" ||
    (!references && record.text.length <= maximumCharacters)
  ) {
    return value;
  }

  // Offsets in the snapshot contract are UTF-16 offsets. Avoid splitting a
  // surrogate pair while retaining an exact prefix, never a generated summary.
  let end = Math.min(record.text.length, maximumCharacters);

  if (end < record.text.length && end > 0 && /[\uD800-\uDBFF]/u.test(record.text[end - 1]!)) {
    end -= 1;
  }

  const text = record.text.slice(0, end);

  const page =
    end === record.text.length
      ? record
      : {
          ...record,
          text,
          endOffset: record.startOffset + text.length,
          nextOffset: record.startOffset + text.length,
          truncated: true,
          contextTruncated: true,
        };

  if (!references) {
    return page;
  }

  const windows = citationWindows(
    references.runId,
    record.source,
    record.startOffset,
    record.text,
    end,
  );

  references.windows.push(...windows);
  const metadata = { ...page };

  delete metadata.text;

  return { ...metadata, passages: windows.map(({ ref, text }) => ({ ref, text })) };
}

/**
 * Project only the model's view. Durable messages, source snapshots, operation
 * payloads and receipts are never rewritten. Preserve complete tool call/result
 * pairs and exact evidence provenance, including during the correction turn.
 */
export function boundResearchModelContext(
  original: ModelParams,
  policy: Pick<ResearchRunPolicy, "maxInputTokens" | "maxOutputTokens" | "contextWindowTokens">,
  finish: boolean,
  references?: ReferenceProjection,
): ModelParams {
  const limit = Math.min(
    policy.maxInputTokens,
    policy.contextWindowTokens - policy.maxOutputTokens,
  );

  const base: ModelParams = {
    ...original,
    prompt: original.prompt
      .map((message) => {
        if (message.role !== "assistant") {
          return message;
        }

        const hasToolCall = message.content.some((part) => part.type === "tool-call");

        return {
          ...message,
          content: message.content.filter(
            (part) => part.type !== "reasoning" && !(hasToolCall && part.type === "text"),
          ),
        };
      })
      .filter((message) => message.role !== "assistant" || message.content.length > 0),
  };

  function project(maximumCharacters: number) {
    const projected = references
      ? { runId: references.runId, windows: [] as CitationWindow[] }
      : undefined;

    const params = {
      ...base,
      prompt: base.prompt.map((message) =>
        message.role === "tool"
          ? {
              ...message,
              content: message.content.map((part) =>
                part.type === "tool-result" && part.output.type === "json"
                  ? {
                      ...part,
                      output: {
                        ...part.output,
                        value: projectEvidence(
                          part.output.value,
                          maximumCharacters,
                          part.toolName === "evidence_read" || part.toolName === "retrieve_sources"
                            ? projected
                            : undefined,
                        ) as typeof part.output.value,
                      },
                    }
                  : part,
              ),
            }
          : message,
      ),
    };

    return { params, windows: projected?.windows ?? [] };
  }

  const full = references ? project(4000) : { params: base, windows: [] };

  // A fitting request retains follow-up tools. The next batch's actual serialized
  // results are bounded before its model call, rather than reserving speculative
  // space and prematurely closing research. Only an overflowing request needs
  // evidence projection and finalization.
  if (finish || researchModelInputBound(full.params) > limit) {
    const finalTool = base.tools?.find(
      (candidate) => candidate.type === "function" && candidate.name === RESEARCH_FINAL_ANSWER_TOOL,
    );

    if (!finalTool) {
      throw new Error("Research structured final-answer tool is unavailable.");
    }

    base.tools = [finalTool];
    base.toolChoice = { type: "tool", toolName: RESEARCH_FINAL_ANSWER_TOOL };
    full.params = { ...full.params, tools: base.tools, toolChoice: base.toolChoice };
  }

  if (researchModelInputBound(full.params) <= limit) {
    references?.windows.push(...full.windows);

    return full.params;
  }

  let low = 0;

  // Authorized evidence tools return at most 4000 UTF-16 characters per page.
  let high = 4000;

  let bounded = project(0);

  if (researchModelInputBound(bounded.params) > limit) {
    throw contextCapacityError("Research instructions and tool metadata exceed the pinned limit.");
  }

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);

    const candidate = project(middle);

    if (researchModelInputBound(candidate.params) <= limit) {
      bounded = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  references?.windows.push(...bounded.windows);

  return bounded.params;
}
