import { and, eq } from "drizzle-orm";
import { z } from "zod";

import type { AssistantMemory } from "../../contracts/assistant";
import { type Principal, WorkspaceError } from "../../contracts/workspace";
import type { Database } from "../repository";
import { researchRuns } from "../research-runs-schema";
import { createKnowledgeOperations } from "./knowledge";
import {
  publishedFindingExpiry,
  publishedFindingSource,
  publishedFindingSubjects,
  requireOwnedResearchRun,
  requirePublishedResearchRun,
} from "./research-sources";
import { deterministicId, sourceValidationBudget } from "./shared";

/** Existing actor-scoped memory, reached through persisted research authority.
 * No contact writes and no second memory store.
 */
export function createResearchMemoryOperations(db: Database) {
  return {
    async recall(value: {
      workspaceId: string;
      runId: string;
      query: string;
      limit?: number;
    }): Promise<AssistantMemory[]> {
      const input = z
        .object({
          workspaceId: z.uuid(),
          runId: z.uuid(),
          query: z.string().max(300),
          limit: z.number().int().min(1).max(10).default(5),
        })
        .parse(value);

      return db.transaction(async (tx) => {
        const [owner] = await tx
          .select({ actorId: researchRuns.actorId })
          .from(researchRuns)
          .where(
            and(eq(researchRuns.workspaceId, input.workspaceId), eq(researchRuns.id, input.runId)),
          )
          .limit(1);

        if (!owner) {
          throw new WorkspaceError("not_found", "Research run not found");
        }

        const principal = { id: owner.actorId, email: null };

        const run = await requireOwnedResearchRun(
          tx,
          principal,
          input.workspaceId,
          input.runId,
          "current-profile",
        );

        if (run.status !== "running") {
          throw new WorkspaceError("conflict", "Research run is not accepting tool reads");
        }

        if (!run.personId) {
          return [];
        }

        const memories = await createKnowledgeOperations(tx).recall(
          principal,
          input.workspaceId,
          input.query,
          run.personId,
        );

        return memories.slice(0, input.limit);
      });
    },

    /** research.completed / research-memory-v1 subscriber entry point.
     * One transaction commits all eligible claims and existing operation receipts.
     * Repeat delivery returns current memory state, including later invalidations.
     */
    async rememberPublishedRun(
      principal: Principal,
      workspaceId: string,
      runId: string,
    ): Promise<AssistantMemory[]> {
      return db.transaction(async (tx) => {
        const { run, report, reportDigest } = await requirePublishedResearchRun(
          tx,
          principal,
          workspaceId,
          runId,
          "current-profile",
        );

        if (!run.personId) {
          return [];
        }

        const memories: AssistantMemory[] = [];

        const knowledge = createKnowledgeOperations(tx);

        const budget = sourceValidationBudget();

        for (const finding of report.findings) {
          if (
            finding.outcome !== "supported" ||
            finding.classification !== "direct-evidence" ||
            !finding.statement ||
            finding.citations.length === 0
          ) {
            continue;
          }

          if (finding.statement.length > 8000) {
            throw new WorkspaceError(
              "conflict",
              "Research finding exceeds the memory content bound",
            );
          }

          const source = await publishedFindingSource(
            tx,
            workspaceId,
            runId,
            reportDigest,
            finding,
            budget,
          );

          const subjects = await publishedFindingSubjects(tx, run, finding, budget);

          for (const subjectId of subjects) {
            const operationId = deterministicId(
              workspaceId,
              runId,
              `research-memory-v1:${reportDigest}:${finding.id}${
                subjectId === run.personId ? "" : `:${subjectId}`
              }`,
            );

            memories.push(
              await knowledge.remember(
                { id: run.actorId, email: null },
                workspaceId,
                {
                  operationId,
                  subjectId,
                  kind: "claim",
                  content: finding.statement,
                  provenance: "source-supported",
                  sources: [source],
                  expiresAt: publishedFindingExpiry(run.payload, finding),
                },
                { researchRunId: runId, researchReportDigest: reportDigest },
                budget,
              ),
            );
          }
        }

        return memories;
      });
    },
  };
}
