import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { validateRunCitations } from "../../ai/research/runs/validation";
import {
  type SummaryResearchTargets,
  summaryResearchTargetsSchema,
} from "../../contracts/analysis/research-targets";
import {
  ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT,
  type AssistantSource,
  ObsoleteResearchMemorySourceError,
} from "../../contracts/assistant";
import {
  researchFactQuestionSchema,
  researchRunDetailSchema,
  type ResearchRunFinding,
  researchSummaryOriginSchema,
} from "../../contracts/research/runs";
import { idSchema, type Principal, WorkspaceError } from "../../contracts/workspace";
import { isSummaryResearchSourceCurrent } from "../analysis";
import { contactDetails } from "../contact-schema";
import { researchRunFindings, researchRuns, researchRunSources } from "../research-runs-schema";
import { noteSummaries } from "../schema";
import { summaryResearchTargets } from "../summary-research-schema";
import {
  authorize,
  fingerprint,
  requireNote,
  requirePerson,
  type SourceValidationBudget,
  sourceValidationBudget,
  type Transaction,
} from "./shared";

export type ResearchSourceCache = {
  publications: Map<string, Awaited<ReturnType<typeof requirePublishedResearchRun>>>;
  findings: Map<string, AssistantSource>;
  snapshots: Map<string, typeof researchRunSources.$inferSelect & { contentDigest: string }>;
  subjects: Map<string, string[]>;
};

function researchCache(budget: SourceValidationBudget): ResearchSourceCache {
  return (budget.research ??= {
    publications: new Map(),
    findings: new Map(),
    snapshots: new Map(),
    subjects: new Map(),
  });
}

function consumeResearchDependencies(budget: SourceValidationBudget, count: number) {
  budget.researchRemaining =
    (budget.researchRemaining ?? ASSISTANT_RESEARCH_VALIDATION_DEPENDENCY_LIMIT) - count;

  if (budget.researchRemaining < 0) {
    throw new WorkspaceError("conflict", "Too many research validation dependencies");
  }
}

const publicationCacheKey = (workspaceId: string, actorId: string, runId: string) =>
  `${workspaceId}:${actorId}:${runId}`;

const findingCacheKey = (
  workspaceId: string,
  runId: string,
  reportDigest: string,
  finding: ResearchRunFinding,
) => fingerprint({ workspaceId, runId, reportDigest, finding });

const snapshotCacheKey = (workspaceId: string, runId: string, sourceId: string) =>
  `${workspaceId}:${runId}:${sourceId}`;

const subjectCacheKey = (
  run: Pick<typeof researchRuns.$inferSelect, "workspaceId" | "id" | "payload">,
  questionId: string,
) => fingerprint({ workspaceId: run.workspaceId, runId: run.id, payload: run.payload, questionId });

export type ResearchPublicationContext = {
  researchRunId: string;
  researchReportDigest: string;
};

type ResearchProfileFence = "historical" | "current-profile";

const MILLISECONDS_PER_DAY = 86_400_000;

const researchFactMappingSchema = z.object({
  factQuestions: z.array(researchFactQuestionSchema).max(8).optional(),
  summaryOrigin: researchSummaryOriginSchema.optional(),
});

/** Subjects come from admitted claim identity, never generated finding prose.
 * Historical reads retain the immutable manifest without requiring today's revision.
 */
export async function publishedFindingSubjects(
  tx: Transaction,
  run: typeof researchRuns.$inferSelect,
  finding: ResearchRunFinding,
  budget: SourceValidationBudget = sourceValidationBudget(),
): Promise<string[]> {
  const mapping = researchFactMappingSchema.parse(run.payload);

  if (!mapping.summaryOrigin) {
    return run.personId ? [run.personId] : [];
  }

  const key = subjectCacheKey(run, finding.questionId);

  const cache = researchCache(budget);

  const cached = cache.subjects.get(key);

  if (cached) {
    return cached;
  }

  const origin = mapping.summaryOrigin;

  const facts = mapping.factQuestions?.filter((fact) => fact.questionId === finding.questionId);

  const claimKey =
    facts?.length === 1
      ? facts[0]!.key
      : !run.personId && !mapping.factQuestions?.length && origin.targetKeys.length === 1
        ? origin.targetKeys[0]
        : undefined;

  if (!claimKey || !origin.targetKeys.includes(claimKey)) {
    throw new WorkspaceError("conflict", "Research finding has no unique Summary claim");
  }

  consumeResearchDependencies(budget, 2);
  const [summary] = await tx
    .select()
    .from(noteSummaries)
    .where(
      and(eq(noteSummaries.workspaceId, run.workspaceId), eq(noteSummaries.id, origin.summaryId)),
    )
    .for("share")
    .limit(1);

  const [ledger] = await tx
    .select()
    .from(summaryResearchTargets)
    .where(
      and(
        eq(summaryResearchTargets.workspaceId, run.workspaceId),
        eq(summaryResearchTargets.summaryId, origin.summaryId),
        eq(summaryResearchTargets.key, `claim:${claimKey}`),
        eq(summaryResearchTargets.kind, "claim"),
        eq(summaryResearchTargets.runId, run.id),
      ),
    )
    .for("share")
    .limit(1);

  const manifest = summaryResearchTargetsSchema.safeParse(summary?.researchTargets);

  if (
    !manifest.success ||
    summary?.snapshotId !== origin.snapshotId ||
    summary.noteId !== run.noteId ||
    !ledger ||
    ledger.status !== "admitted" ||
    fingerprint(ledger.targetKeys) !== fingerprint([claimKey])
  ) {
    throw new WorkspaceError("conflict", "Research claim provenance is unavailable");
  }

  const claims: SummaryResearchTargets["claims"] = manifest.data.claims.filter(
    (claim) => claim.key === claimKey,
  );

  if (claims.length !== 1) {
    throw new WorkspaceError("conflict", "Research claim identity is ambiguous");
  }

  const claim = claims[0]!;

  if (claim.needsClarification) {
    throw new WorkspaceError("conflict", "Research claim subject needs clarification");
  }

  const subjects: string[] = [];

  for (const personKey of claim.personKeys) {
    const people = manifest.data.people.filter((person) => person.key === personKey);

    if (people.length !== 1 || !people[0]!.personId) {
      throw new WorkspaceError("conflict", "Research claim subject is unresolved");
    }

    subjects.push(people[0]!.personId);
  }

  const unique = [...new Set(subjects)].sort();

  if (
    fingerprint(unique) !== fingerprint([...new Set(ledger.personIds)].sort()) ||
    (run.personId === null ? unique.length !== 0 : !unique.includes(run.personId))
  ) {
    throw new WorkspaceError("conflict", "Research claim subjects changed");
  }

  for (const subjectId of unique) {
    await requirePerson(tx, run.workspaceId, subjectId);
  }

  cache.subjects.set(key, unique);

  return unique;
}

/** Call after validateSources so publication/citation validation shares its cache. */
export async function validateResearchMemorySubjects(
  tx: Transaction,
  principal: Principal,
  workspaceId: string,
  subjectId: string | null,
  sources: AssistantSource[],
  budget: SourceValidationBudget,
) {
  for (const source of sources) {
    if (source.kind !== "research-finding") {
      continue;
    }

    const publication = researchCache(budget).publications.get(
      publicationCacheKey(workspaceId, principal.id, source.researchRunId!),
    );

    const finding = publication?.report.findings.find((entry) => entry.id === source.id);

    if (!publication || !finding) {
      throw new WorkspaceError("conflict", "Research memory source is not validated");
    }

    const subjects = await publishedFindingSubjects(tx, publication.run, finding, budget);

    if (subjectId && !subjects.includes(subjectId)) {
      throw new WorkspaceError("conflict", "Research memory subject does not match its finding");
    }
  }
}

/** Preserve the per-fact freshness policy pinned to the accepted run. Use the
 * oldest supporting snapshot so a newer citation cannot refresh older evidence.
 * No wall clock is used: delivery retries produce exactly the same write.
 */
export function publishedFindingExpiry(
  payload: unknown,
  finding: ResearchRunFinding,
): string | null {
  const mapping = researchFactMappingSchema.parse(payload);

  const facts =
    mapping.factQuestions?.filter((fact) => fact.questionId === finding.questionId) ?? [];

  if (facts.length > 1 || (mapping.factQuestions && facts.length !== 1)) {
    throw new WorkspaceError("conflict", "Published finding has no unique fact mapping");
  }

  const maxAgeDays = facts[0]?.maxAgeDays;

  if (maxAgeDays === undefined) {
    return null;
  }

  const observedAt = Math.min(
    ...finding.citations.map((citation) => Date.parse(citation.retrievedAt)),
  );

  if (!Number.isFinite(observedAt)) {
    throw new WorkspaceError("conflict", "Research freshness requires dated evidence");
  }

  return new Date(observedAt + maxAgeDays * MILLISECONDS_PER_DAY).toISOString();
}

/** Lifecycle order matches research operations: summary source before person/run.
 * Completed publication is a different write authority from a running chat turn.
 * Historical validation checks existence, not today's authored profile revision.
 */
export async function requireOwnedResearchRun(
  tx: Transaction,
  principal: Principal,
  workspaceId: string,
  runId: string,
  profileFence: ResearchProfileFence = "historical",
) {
  idSchema.parse(workspaceId);
  idSchema.parse(runId);
  await authorize(tx, principal, workspaceId);
  const scope = and(
    eq(researchRuns.workspaceId, workspaceId),
    eq(researchRuns.id, runId),
    eq(researchRuns.actorId, principal.id),
  );

  const [hint] = await tx.select().from(researchRuns).where(scope).limit(1);

  if (!hint) {
    throw new WorkspaceError("not_found", "Research run not found");
  }

  if (profileFence === "current-profile") {
    const { summaryOrigin } = z
      .object({
        summaryOrigin: researchSummaryOriginSchema.optional(),
      })
      .parse(hint.payload);

    if (
      summaryOrigin &&
      !(await isSummaryResearchSourceCurrent(tx, principal, workspaceId, summaryOrigin))
    ) {
      throw new ObsoleteResearchMemorySourceError("summary-source");
    }
  }

  if (hint.noteId) {
    await requireNote(tx, workspaceId, hint.noteId);
  }

  if (hint.personId) {
    const person = await requirePerson(tx, workspaceId, hint.personId);

    if (profileFence === "current-profile") {
      const [contact] = await tx
        .select({ revision: contactDetails.revision })
        .from(contactDetails)
        .where(
          and(
            eq(contactDetails.workspaceId, workspaceId),
            eq(contactDetails.personId, hint.personId),
          ),
        )
        .for("share")
        .limit(1);

      if (
        person.revision !== hint.personRevision ||
        (contact?.revision ?? 0) !== hint.contactRevision
      ) {
        throw new ObsoleteResearchMemorySourceError("profile-revision");
      }
    }
  }

  const [run] = await tx.select().from(researchRuns).where(scope).for("share").limit(1);

  if (
    !run ||
    run.noteId !== hint.noteId ||
    run.personId !== hint.personId ||
    run.personRevision !== hint.personRevision ||
    run.contactRevision !== hint.contactRevision ||
    fingerprint(run.payload) !== fingerprint(hint.payload)
  ) {
    throw new WorkspaceError("conflict", "Research scope changed");
  }

  return run;
}

export async function requirePublishedResearchRun(
  tx: Transaction,
  principal: Principal,
  workspaceId: string,
  runId: string,
  profileFence: ResearchProfileFence = "historical",
) {
  const run = await requireOwnedResearchRun(tx, principal, workspaceId, runId, profileFence);

  return { run, ...parseResearchPublication(run) };
}

function parseResearchPublication(
  run: Pick<typeof researchRuns.$inferSelect, "status" | "report">,
) {
  const parsed = researchRunDetailSchema.shape.report.safeParse(run.report);

  if (run.status !== "completed" || !parsed.success || !parsed.data) {
    throw new WorkspaceError("conflict", "Research has no completed publication");
  }

  if (
    parsed.data.findings.length > 50 ||
    new Set(parsed.data.findings.map((finding) => finding.id)).size !== parsed.data.findings.length
  ) {
    throw new WorkspaceError(
      "conflict",
      "Research publication exceeds the finding validation bound",
    );
  }

  return { report: parsed.data, reportDigest: fingerprint(parsed.data) };
}

/** Exact accounting keys from the same immutable report and caches as validation.
 * Discovery never treats this projection as proof that citations remain valid.
 */
export function researchValidationDependencies(
  principal: Principal,
  run: Pick<
    typeof researchRuns.$inferSelect,
    "id" | "workspaceId" | "payload" | "status" | "report"
  >,
  source: AssistantSource,
): string[] {
  const { report, reportDigest } = parseResearchPublication(run);

  if (
    source.researchRunId !== run.id ||
    source.researchReportVersion !== "research-report-v1" ||
    source.researchReportDigest !== reportDigest
  ) {
    throw new WorkspaceError("conflict", "Research publication changed");
  }

  const reportSource = source.kind === "research-report";

  const findings = reportSource
    ? report.findings.filter((finding) => finding.citations.length > 0)
    : report.findings.filter((finding) => finding.id === source.id);

  if (
    (reportSource && (source.id !== run.id || source.researchFindingDigest !== undefined)) ||
    (!reportSource && (findings.length !== 1 || !source.researchFindingDigest))
  ) {
    throw new WorkspaceError("conflict", "Research source identity is invalid");
  }

  const keys = new Set([
    `publication:${publicationCacheKey(run.workspaceId, principal.id, run.id)}`,
  ]);

  const origin = researchFactMappingSchema.parse(run.payload).summaryOrigin;

  for (const finding of findings) {
    keys.add(`finding:${findingCacheKey(run.workspaceId, run.id, reportDigest, finding)}`);

    for (const citation of finding.citations) {
      keys.add(`snapshot:${snapshotCacheKey(run.workspaceId, run.id, citation.sourceId)}`);
    }

    if (!reportSource && origin) {
      const subject = subjectCacheKey(run, finding.questionId);

      keys.add(`manifest:${subject}`);
      keys.add(`subject-ledger:${subject}`);
    }
  }

  return [...keys];
}

/** Verify the persisted finding and literal citations, not an arbitrary URL.
 * The digest pins both the finding and its immutable evidence snapshots.
 * Literal citation validity is not a claim of semantic entailment.
 */
export async function publishedFindingSource(
  tx: Transaction,
  workspaceId: string,
  runId: string,
  reportDigest: string,
  finding: ResearchRunFinding,
  budget: SourceValidationBudget = sourceValidationBudget(),
): Promise<AssistantSource> {
  const cache = researchCache(budget);

  const findingKey = findingCacheKey(workspaceId, runId, reportDigest, finding);

  const cached = cache.findings.get(findingKey);

  if (cached) {
    return cached;
  }

  consumeResearchDependencies(budget, 1);
  const [saved] = await tx
    .select()
    .from(researchRunFindings)
    .where(
      and(
        eq(researchRunFindings.workspaceId, workspaceId),
        eq(researchRunFindings.runId, runId),
        eq(researchRunFindings.id, finding.id),
      ),
    )
    .for("share")
    .limit(1);

  if (
    !saved ||
    fingerprint({
      id: saved.id,
      questionId: saved.questionId,
      outcome: saved.outcome,
      statement: saved.statement,
      classification: saved.classification,
      explanation: saved.explanation,
      citations: saved.citations,
    }) !==
      fingerprint({
        id: finding.id,
        questionId: finding.questionId,
        outcome: finding.outcome,
        statement: finding.statement,
        classification: finding.classification,
        explanation: finding.explanation,
        citations: finding.citations,
      }) ||
    finding.citations.length === 0
  ) {
    throw new WorkspaceError("conflict", "Published research finding is unavailable");
  }

  const sourceIds = [...new Set(finding.citations.map((citation) => citation.sourceId))].sort();

  const snapshotKey = (id: string) => snapshotCacheKey(workspaceId, runId, id);

  const missingIds = sourceIds.filter((id) => !cache.snapshots.has(snapshotKey(id)));

  consumeResearchDependencies(budget, missingIds.length);
  const loaded = missingIds.length
    ? await tx
        .select()
        .from(researchRunSources)
        .where(
          and(
            eq(researchRunSources.workspaceId, workspaceId),
            eq(researchRunSources.runId, runId),
            inArray(researchRunSources.id, missingIds),
          ),
        )
        .orderBy(researchRunSources.id)
        .for("share")
    : [];

  for (const snapshot of loaded) {
    cache.snapshots.set(snapshotKey(snapshot.id), {
      ...snapshot,
      contentDigest: fingerprint(snapshot.content),
    });
  }

  const snapshots = sourceIds.flatMap((id) => {
    const snapshot = cache.snapshots.get(snapshotKey(id));

    return snapshot ? [snapshot] : [];
  });

  const valid = validateRunCitations(
    finding.citations,
    snapshots.map((source) => ({
      sourceId: source.id,
      url: source.url,
      text: source.content,
      retrievedAt: source.retrievedAt.toISOString(),
    })),
  );

  if (!valid.valid) {
    throw new WorkspaceError("conflict", "Published research citations changed");
  }

  const source: AssistantSource = {
    kind: "research-finding",
    id: finding.id,
    label: "Published research finding",
    researchRunId: runId,
    researchReportVersion: "research-report-v1",
    researchReportDigest: reportDigest,
    researchFindingDigest: fingerprint({
      finding,
      snapshots: snapshots.map((source) => ({
        id: source.id,
        digest: source.digest,
        contentDigest: source.contentDigest,
        retrievedAt: source.retrievedAt.toISOString(),
      })),
    }),
  };

  cache.findings.set(findingKey, source);

  return source;
}

export async function validatePublishedResearchSource(
  tx: Transaction,
  principal: Principal,
  workspaceId: string,
  source: AssistantSource,
  budget: SourceValidationBudget,
) {
  if (
    !source.researchRunId ||
    source.researchReportVersion !== "research-report-v1" ||
    !source.researchReportDigest
  ) {
    throw new WorkspaceError("conflict", "Research sources require an exact publication");
  }

  const cache = researchCache(budget);

  const publicationKey = publicationCacheKey(workspaceId, principal.id, source.researchRunId);

  let publication = cache.publications.get(publicationKey);

  if (!publication) {
    consumeResearchDependencies(budget, 1);
    publication = await requirePublishedResearchRun(
      tx,
      principal,
      workspaceId,
      source.researchRunId,
    );
    cache.publications.set(publicationKey, publication);
  }

  const { report, reportDigest } = publication;

  if (reportDigest !== source.researchReportDigest) {
    throw new WorkspaceError("conflict", "Research publication changed");
  }

  if (source.kind === "research-report") {
    if (source.id !== source.researchRunId || source.researchFindingDigest !== undefined) {
      throw new WorkspaceError("conflict", "Research report identity is invalid");
    }

    // Reports with evidence gaps remain valid reports, not evidence for a fact.
    for (const finding of report.findings.filter((entry) => entry.citations.length > 0)) {
      await publishedFindingSource(
        tx,
        workspaceId,
        source.researchRunId,
        reportDigest,
        finding,
        budget,
      );
    }

    return;
  }

  const finding = report.findings.find((entry) => entry.id === source.id);

  if (!finding || !source.researchFindingDigest) {
    throw new WorkspaceError("conflict", "Research finding identity is invalid");
  }

  const current = await publishedFindingSource(
    tx,
    workspaceId,
    source.researchRunId,
    reportDigest,
    finding,
    budget,
  );

  if (current.researchFindingDigest !== source.researchFindingDigest) {
    throw new WorkspaceError("conflict", "Research finding evidence changed");
  }

  await publishedFindingSubjects(tx, publication.run, finding, budget);
}
