import { readSummaryResearchManifest } from "./read";
import { createAnalysisRepository } from "./repository";
import sources from "./sources";

export type { AnalysisExecution } from "./repository";
export {
  createAnalysisRepository,
  isSummaryResearchSourceCurrent,
  loadSummaryResearchSource,
} from "./repository";

const analysis = {
  create: createAnalysisRepository,
  read: { researchManifest: readSummaryResearchManifest },
  sources,
};

export default analysis;
