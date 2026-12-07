import { analysisJobSchema, savedSummarySchema } from "../../contracts/analysis";
import type { analysisJobs, noteSummaries } from "../schema";

export function publicJob(
  row: Pick<
    typeof analysisJobs.$inferSelect,
    "id" | "commandId" | "noteId" | "status" | "source" | "error" | "createdAt" | "updatedAt"
  >,
  resultId: string | null,
) {
  return analysisJobSchema.parse({
    id: row.id,
    commandId: row.commandId,
    noteId: row.noteId,
    status: row.status,
    source: row.source,
    resultId,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function publicSummary(
  row: Pick<
    typeof noteSummaries.$inferSelect,
    | "id"
    | "noteId"
    | "jobId"
    | "version"
    | "snapshotId"
    | "source"
    | "analysis"
    | "provenance"
    | "createdAt"
  >,
) {
  return savedSummarySchema.parse({
    id: row.id,
    noteId: row.noteId,
    jobId: row.jobId,
    version: row.version,
    snapshotId: row.snapshotId,
    source: row.source,
    analysis: row.analysis,
    provenance: row.provenance,
    createdAt: row.createdAt.toISOString(),
  });
}
