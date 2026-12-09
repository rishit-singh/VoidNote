import {
  assistantToolSchemasV8,
  assistantToolSchemasV9,
  toolDescriptionsV8,
  toolDescriptionsV9,
} from "./current";
import {
  type AssistantToolName,
  assistantToolSchemasV6,
  historicalAssistantTools,
} from "./historical";

export {
  assistantNoteReadSchemaV9,
  assistantToolSchemasV8,
  assistantToolSchemasV9,
  resolvedSourceWriteSchemas,
} from "./current";
export {
  assistantToolDescriptions,
  type AssistantToolInput,
  type AssistantToolName,
  assistantToolSchemas,
  assistantToolSchemasV3,
  assistantToolSchemasV5,
  assistantToolSchemasV6,
  assistantToolSchemasV7,
  transcriptReadInputSchema,
} from "./historical";
export { assistantOperationId } from "./operation-id";

export function resolveAssistantExecutionContract(version: string) {
  const summaryFirst = version === "assistant-skills-v9";

  const current = version === "assistant-skills-v8" || summaryFirst;

  const tools = assistantToolsForVersion(version);

  const requiredContext = version === "assistant-skills-v5";

  const modernTools = Object.hasOwn(tools.schemas, "research_lookup");

  return {
    version,
    current,
    summaryFirst,
    sourceReferences: current || version === "assistant-skills-v7",
    compactEvidence: modernTools || requiredContext,
    modernTools,
    profileWrites: Object.hasOwn(tools.schemas, "contacts_update"),
    requiredContext,
    tools,
  } as const;
}

/** Resolve the saved pin rather than the policy for new turns. */
export function assistantToolsForVersion(
  version: string,
): ReturnType<typeof historicalAssistantTools> {
  if (version === "assistant-skills-v9") {
    return { schemas: assistantToolSchemasV9, descriptions: toolDescriptionsV9 };
  }

  if (version === "assistant-skills-v8") {
    return { schemas: assistantToolSchemasV8, descriptions: toolDescriptionsV8 };
  }

  return historicalAssistantTools(version);
}

export function assistantToolSchemaForVersion(version: string, name: AssistantToolName) {
  return assistantToolsForVersion(version).schemas[name];
}

export const assistantToolNames = Object.keys(assistantToolSchemasV6) as AssistantToolName[];

export function assistantToolNamesForVersion(version: string): AssistantToolName[] {
  return Object.keys(assistantToolsForVersion(version).schemas) as AssistantToolName[];
}
