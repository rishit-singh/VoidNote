import { and, eq, inArray, sql } from "drizzle-orm";

import type { ContactResearchHistoryEntry } from "../../contracts/research/contact-history";
import type { ResearchRunDetail } from "../../contracts/research/runs";
import type { Principal } from "../../contracts/workspace";
import type { Database } from "../repository";
import { summaryResearchTargets } from "../summary-research-schema";
import { createResearchRepository } from "./repository";
import { createResearchRunsRepository } from "./runs";

/** A contact projection must not attribute another subject's claims to this profile. */
export function projectContactResearchRun(
  run: ResearchRunDetail,
  claimKeys: ReadonlySet<string>,
): ResearchRunDetail {
  if (!run.summaryOrigin) {
    return run;
  }

  const requestedKeys = new Set(run.summaryOrigin.targetKeys);

  const factRequests = run.factRequests.filter(
    (fact) => requestedKeys.has(fact.key) && claimKeys.has(fact.key),
  );

  const questionIds = new Set(factRequests.map((fact) => fact.questionId));

  // Person-free summary assignments contain one claim and no fact-key mapping.
  const singleClaim =
    run.factRequests.length === 0 &&
    run.summaryOrigin.targetKeys.length === 1 &&
    claimKeys.has(run.summaryOrigin.targetKeys[0]!);

  const relevant = (finding: ResearchRunDetail["findings"][number]) =>
    singleClaim || questionIds.has(finding.questionId);

  return {
    ...run,
    question: "Summary research findings about this contact",
    factRequests,
    subquestions: [],
    findings: run.findings.filter(relevant),
    // Narrative and gaps have no claim identity. Keep them on the full report only.
    gaps: [],
    report: run.report
      ? {
          ...run.report,
          answer: "",
          findings: run.report.findings.filter(relevant),
          gaps: [],
        }
      : null,
  };
}

/** A read projection over the two canonical generations; never copies findings. */
export function createContactResearchHistoryRepository(db: Database) {
  return {
    async list(
      principal: Principal,
      workspaceId: string,
      personId: string,
    ): Promise<ContactResearchHistoryEntry[]> {
      const [batches, runs] = await Promise.all([
        createResearchRepository(db).list(principal, workspaceId, personId),
        createResearchRunsRepository(db).list(principal, workspaceId, {
          personId,
          status: "all",
          limit: 20,
        }),
      ]);

      const summaryRuns = runs.filter((run) => run.summaryOrigin);

      const claims = summaryRuns.length
        ? await db
            .select({
              runId: summaryResearchTargets.runId,
              summaryId: summaryResearchTargets.summaryId,
              targetKeys: summaryResearchTargets.targetKeys,
            })
            .from(summaryResearchTargets)
            .where(
              and(
                eq(summaryResearchTargets.workspaceId, workspaceId),
                eq(summaryResearchTargets.kind, "claim"),
                inArray(
                  summaryResearchTargets.runId,
                  summaryRuns.map((run) => run.id),
                ),
                sql`${summaryResearchTargets.personIds} @> ${JSON.stringify([personId])}::jsonb`,
              ),
            )
        : [];

      const entries: ContactResearchHistoryEntry[] = [
        ...batches.flatMap((batch) =>
          batch.items
            .filter((item) => item.personId === personId)
            .map((item) => ({
              kind: "batch" as const,
              batchId: batch.id,
              createdAt: batch.createdAt,
              canCancel: batch.items.length === 1,
              item,
            })),
        ),
        ...runs.map((run) => ({
          kind: "run" as const,
          run: projectContactResearchRun(
            run,
            new Set(
              claims
                .filter(
                  (claim) =>
                    claim.runId === run.id && claim.summaryId === run.summaryOrigin?.summaryId,
                )
                .flatMap((claim) => claim.targetKeys),
            ),
          ),
        })),
      ];

      return entries.sort((left, right) =>
        (right.kind === "run" ? right.run.createdAt : right.createdAt).localeCompare(
          left.kind === "run" ? left.run.createdAt : left.createdAt,
        ),
      );
    },
  };
}
