import {
  ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT,
  ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT,
  assistantMessageSchema,
  type AssistantSource,
  assistantSourceIdentity,
} from "../../contracts/assistant";
import type { AssistantCompletion } from "./services/ports";

const historicalRetrievalIntroduction =
  /^(?:i(?:'|’)ll (?:look|check|search|review|read|find|pull)|let me (?:look|check|search|review|read|find)|i(?:'|’)m going to (?:look|check|search|review|read|find))\b[^.!?]*[.!?]?$/i;

type AnswerPart = { type: string; text?: string };

/** Pure selection also works after native message recovery; no callback state is needed. */
export function finalAssistantAnswerText(parts: ReadonlyArray<AnswerPart>): string {
  let start = 0;

  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (parts[index]!.type === "step-start") {
      start = index;
      break;
    }
  }

  const finalStep = parts.slice(start);

  if (finalStep.some((part) => part.type.startsWith("tool-") || part.type === "dynamic-tool")) {
    return "";
  }

  return finalStep
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

function uniqueSources(sources: AssistantSource[]): AssistantSource[] {
  return [...new Map(sources.map((source) => [assistantSourceIdentity(source), source])).values()];
}

/** Admission must run before exposing evidence or dispatching a reserved write.
 * The caller supplies retained root-owned closures after acknowledged invalidations.
 * Research validation keys bound internal publication/snapshot work separately
 * from public source identities. Publication still revalidates both live.
 */
export function assistantPublicationCapacity(
  sources: readonly AssistantSource[],
  reservedDependencies = 0,
  validationDependencies: readonly string[] = [],
): { fits: boolean; measured: number; limit: number; remaining: number } {
  if (!Number.isSafeInteger(reservedDependencies) || reservedDependencies < 0) {
    throw new RangeError("Invalid publication dependency reservation.");
  }

  const measured = new Set(sources.map(assistantSourceIdentity)).size + reservedDependencies;

  const researchMeasured = new Set(validationDependencies).size;

  if (researchMeasured > ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT) {
    return {
      fits: false,
      measured: researchMeasured,
      limit: ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT,
      remaining: 0,
    };
  }

  return {
    fits: measured <= ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT,
    measured,
    limit: ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT,
    remaining: Math.max(
      0,
      Math.min(
        ASSISTANT_PUBLICATION_DEPENDENCY_LIMIT - measured,
        ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT - researchMeasured,
      ),
    ),
  };
}

type PublicationPreparation =
  | { kind: "complete"; completion: AssistantCompletion }
  | { kind: "failure"; error: string; preferWriteFailure: boolean };

export function prepareAssistantPublication(
  // The runtime supplies only the final answer step, never narration before tool calls.
  text: string,
  { tools, memoryMutations, profileMutations }: Omit<AssistantCompletion, "text" | "sources">,
  answerSemantics: "final-step" | "historical" = "final-step",
): PublicationPreparation {
  if (!text.trim() || text.length > 100_000) {
    return {
      kind: "failure",
      error: "The assistant did not produce a valid final reply.",
      preferWriteFailure: true,
    };
  }

  if (
    answerSemantics === "historical" &&
    tools.some(
      (entry) =>
        entry.status === "succeeded" &&
        ["notes_search", "notes_get", "artifact_get"].includes(entry.name),
    ) &&
    historicalRetrievalIntroduction.test(text.trim())
  ) {
    return {
      kind: "failure",
      error: "The assistant exhausted its turn without producing an evidence-based answer.",
      preferWriteFailure: true,
    };
  }

  const sources = uniqueSources(tools.flatMap((entry) => entry.sources));

  if (!assistantPublicationCapacity(sources).fits) {
    return {
      kind: "failure",
      error: "The assistant reply exceeds its source dependency limit.",
      preferWriteFailure: false,
    };
  }

  return {
    kind: "complete",
    completion: {
      text,
      tools,
      sources: assistantMessageSchema.shape.sources.parse(sources),
      ...(memoryMutations?.length ? { memoryMutations } : {}),
      ...(profileMutations?.length ? { profileMutations } : {}),
    },
  };
}
