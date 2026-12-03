import { z } from "zod";

import { type AssistantSource, assistantSourceSchema } from "../../contracts/assistant";
import type { AssistantCompletion } from "./services/ports";

const retrievalOnlyIntroduction =
  /^(?:i(?:'|’)ll (?:look|check|search|review|read|find|pull)|let me (?:look|check|search|review|read|find)|i(?:'|’)m going to (?:look|check|search|review|read|find))\b[^.!?]*[.!?]?$/i;

function uniqueSources(sources: AssistantSource[]): AssistantSource[] {
  return [
    ...new Map(
      sources.map((source) => {
        const identity = [source.kind, source.id, source.revision ?? null];

        const key =
          source.researchRunId || source.researchBatchId
            ? JSON.stringify([
                ...identity,
                source.researchRunId ?? null,
                source.researchBatchId ?? null,
              ])
            : JSON.stringify(identity);

        return [key, source];
      }),
    ).values(),
  ];
}

type PublicationPreparation =
  | { kind: "complete"; completion: AssistantCompletion }
  | { kind: "failure"; error: string; preferWriteFailure: boolean };

export function prepareAssistantPublication(
  text: string,
  { tools, memoryMutations, profileMutations }: Omit<AssistantCompletion, "text" | "sources">,
): PublicationPreparation {
  const usedEvidenceRead = tools.some(
    (entry) =>
      entry.status === "succeeded" &&
      ["notes_search", "notes_get", "artifact_get"].includes(entry.name),
  );

  const failure =
    !text.trim() || text.length > 100_000
      ? "The assistant did not produce a valid final reply."
      : usedEvidenceRead && retrievalOnlyIntroduction.test(text.trim())
        ? "The assistant exhausted its turn without producing an evidence-based answer."
        : null;

  if (failure) {
    return { kind: "failure", error: failure, preferWriteFailure: true };
  }

  const sources = uniqueSources(tools.flatMap((entry) => entry.sources));

  if (sources.length > 100) {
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
      sources: z.array(assistantSourceSchema).max(100).parse(sources),
      ...(memoryMutations?.length ? { memoryMutations } : {}),
      ...(profileMutations?.length ? { profileMutations } : {}),
    },
  };
}
