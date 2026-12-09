import type { AssistantSource } from "../../contracts/assistant";
import type { Principal } from "../../contracts/workspace";
import type { Database } from "../repository";
import createHistoryOperations from "./history";
import { createKnowledgeOperations } from "./knowledge";
import { createAssistantProfileRepository } from "./profiles";
import { createPublicationOperations } from "./publications";
import { createRetrievalOperations } from "./retrieval";
import { readDependencies } from "./source-fences";
import { createTurnOperations } from "./turns";

export function createAssistantRepository(db: Database) {
  const read = createHistoryOperations(db);

  return {
    read,
    readDependencies: (principal: Principal, workspaceId: string, sources: AssistantSource[]) =>
      readDependencies(db, principal, workspaceId, sources),
    history: read.history,
    contextHistory: read.context,
    ...createTurnOperations(db),
    ...createKnowledgeOperations(db),
    ...createPublicationOperations(db),
    ...createRetrievalOperations(db),
    ...createAssistantProfileRepository(db),
  };
}

export { createAssistantEvidenceRepository } from "./evidence";
export type { AssistantProfileWriteContext } from "./profiles";
export { createAssistantProfileRepository } from "./profiles";
export type { AssistantArtifactDeletion, AssistantArtifactPublication } from "./publications";
export { createResearchMemoryOperations } from "./research-memory";
export type {
  AssistantHistoryHit,
  AssistantHistoryRetrieval,
  AssistantHistoryToolHit,
} from "./retrieval";
export type { AssistantWriteContext } from "./shared";
export { readAssistantTranscriptEvidence } from "./transcript-evidence";
export type { AssistantTurnOutput } from "./turns";
export type AssistantRepository = ReturnType<typeof createAssistantRepository>;

const assistant = { create: createAssistantRepository };

export default assistant;
