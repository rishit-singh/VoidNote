import { createHash } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import type { ResearchRunPolicy } from "../../config/research-runs";
import type { ApplicationEventInput } from "../../contracts/activity";
import type { SummaryResearchTargets } from "../../contracts/analysis/research-targets";
import { summaryResearchStatusSchema } from "../../contracts/analysis/research-targets";
import {
  type RequestResearchRun,
  requestResearchRunSchema,
  RESEARCH_MAIN_QUESTION_MAX_CHARACTERS,
} from "../../contracts/research/runs";
import { type Principal, WorkspaceError } from "../../contracts/workspace";
import analysis, { loadSummaryResearchSource } from "../analysis";
import { contactDetails } from "../contact-schema";
import type { Database } from "../repository";
import { noteSummaries } from "../schema";
import { summaryResearchTargets } from "../summary-research-schema";
import { createResearchRunsRepository } from "./runs";

type Target = typeof summaryResearchTargets.$inferInsert;

type Source = Awaited<ReturnType<typeof loadSummaryResearchSource>>;

/** UI/API consumer: unresolved and blocked work remains visible on historical summaries. */
export async function readSummaryResearchStatus(
  db: Database,
  principal: Principal,
  workspaceId: string,
  summaryId: string,
) {
  return db.transaction(async (tx) => {
    const manifest = await analysis.read.researchManifest(tx, {
      principal,
      workspaceId,
      summaryId,
    });

    const targets = await tx
      .select({
        key: summaryResearchTargets.key,
        kind: summaryResearchTargets.kind,
        status: summaryResearchTargets.status,
        targetKeys: summaryResearchTargets.targetKeys,
        personIds: summaryResearchTargets.personIds,
        runId: summaryResearchTargets.runId,
        reason: summaryResearchTargets.reason,
      })
      .from(summaryResearchTargets)
      .where(
        and(
          eq(summaryResearchTargets.workspaceId, workspaceId),
          eq(summaryResearchTargets.summaryId, summaryId),
        ),
      )
      .orderBy(summaryResearchTargets.key);

    return summaryResearchStatusSchema.parse({
      summaryId,
      manifest,
      targets,
    });
  });
}

export function summaryResearchCommandId(workspaceId: string, summaryId: string, key: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify(["summary-research-v1", workspaceId, summaryId, key]))
    .digest("hex");

  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

/** Pure grouping preserves every claim and secondary subject without biography fan-out. */
export function groupSummaryResearchTargets(manifest: SummaryResearchTargets) {
  const people = new Map(manifest.people.map((person) => [person.key, person]));

  const groups = new Map<string, typeof manifest.claims>();

  const unresolved = new Set<string>();

  for (const claim of manifest.claims) {
    const subjects = claim.personKeys.map((key) => people.get(key));

    if (claim.needsClarification || subjects.some((person) => !person?.personId)) {
      unresolved.add(claim.key);
      continue;
    }

    const primary = subjects.map((person) => person!.personId!).sort()[0];

    const groupKey = primary ? `person:${primary}` : `claim:${claim.key}`;

    const group = groups.get(groupKey) ?? [];

    group.push(claim);
    groups.set(groupKey, group);
  }

  return { groups, unresolved };
}

export function prepareSummaryResearchTargets(
  workspaceId: string,
  source: Source,
  policy: ResearchRunPolicy | null,
  contacts: Map<string, number>,
): Target[] {
  const summaryId = source.summary.id;

  const base = { workspaceId, summaryId };

  const manifest: SummaryResearchTargets | null = source.researchTargets;

  if (!manifest) {
    return [
      {
        ...base,
        key: "coverage",
        kind: "coverage",
        status: "historical",
        reason: "Summary predates research extraction; regenerate explicitly.",
      },
    ];
  }

  const { groups, unresolved } = groupSummaryResearchTargets(manifest);

  const people = new Map(manifest.people.map((person) => [person.key, person]));

  const referenced = new Set(manifest.claims.flatMap((claim) => claim.personKeys));

  const rows: Target[] = [
    {
      ...base,
      key: "coverage",
      kind: "coverage",
      status: manifest.coverage,
      reason: manifest.gaps.join("\n") || null,
    },
  ];

  for (const person of manifest.people) {
    rows.push({
      ...base,
      key: `person:${person.key}`,
      kind: "person",
      targetKeys: [person.key],
      personIds: person.personId ? [person.personId] : [],
      status: !person.personId
        ? "unresolved"
        : referenced.has(person.key)
          ? "complete"
          : "no-checkable-claims",
      reason: !person.personId
        ? "Identity is not confidently pinned in the Summary snapshot."
        : null,
    });
  }

  const noteQuestions = new Map<string, string>();

  for (const claim of manifest.claims) {
    const row: Target = {
      ...base,
      key: `claim:${claim.key}`,
      kind: "claim",
      targetKeys: [claim.key],
      personIds: claim.personKeys.flatMap((key) => people.get(key)?.personId ?? []),
      status: unresolved.has(claim.key) ? "unresolved" : policy ? "pending" : "blocked",
      reason: unresolved.has(claim.key)
        ? (claim.needsClarification ?? "Resolve every subject before research admission.")
        : policy
          ? null
          : "Automatic research or configured discovery is disabled.",
    };

    rows.push(row);

    if (claim.personKeys.length === 0 && !unresolved.has(claim.key)) {
      const key = `claim:${claim.key}`;

      const question =
        manifest.version === "summary-research-v2" && claim.entitySubjects?.length
          ? `${claim.statement}\nResearch subjects: ${claim.entitySubjects.join("; ")}`
          : claim.statement;

      if (question.length > RESEARCH_MAIN_QUESTION_MAX_CHARACTERS) {
        row.status = "blocked";
        row.reason = "The statement and its required subjects exceed the research question limit.";
        groups.delete(key);
      } else {
        noteQuestions.set(key, question);
      }
    }
  }

  for (const [groupKey, claims] of groups) {
    // Fact requests preserve their own keys; overflow creates additional tracked assignments.
    for (let offset = 0; offset < claims.length; offset += 8) {
      const batch = claims.slice(offset, offset + 8);

      const key = `assignment:${groupKey}:${offset / 8}`;

      const personId = groupKey.startsWith("person:") ? groupKey.slice(7) : null;

      const targetKeys = batch.map((claim) => claim.key);

      const personIds = [
        ...new Set(
          batch.flatMap((claim) =>
            claim.personKeys.flatMap((personKey) => people.get(personKey)?.personId ?? []),
          ),
        ),
      ].sort();

      const commandId = summaryResearchCommandId(workspaceId, summaryId, key);

      const payload: RequestResearchRun = requestResearchRunSchema.parse({
        workspaceId,
        commandId,
        noteId: source.summary.noteId,
        personId,
        question: personId
          ? "Check the cited factual assertions about this person from the exact saved Summary."
          : noteQuestions.get(groupKey),
        ...(personId
          ? {
              factRequests: batch.map((claim) => ({ key: claim.key, question: claim.statement })),
              expectedProfileRevision: source.reference.profiles.find(
                (profile) => profile.personId === personId,
              )!.revision,
              expectedContactRevision: contacts.get(personId) ?? 0,
            }
          : {}),
        summaryOrigin: { summaryId, snapshotId: source.reference.snapshotId, targetKeys },
        discoverSources: true,
        sourceUrls: [],
        subquestions: [],
      });

      rows.push({
        ...base,
        key,
        kind: "assignment",
        targetKeys,
        personIds,
        commandId,
        payload,
        policy,
        status: policy ? "pending" : "blocked",
        reason: policy ? null : "Automatic research or configured discovery is disabled.",
      });
    }
  }

  return rows;
}

/** No external work: persist exact commands, then admit existing durable research runs. */
export async function admitSummaryResearch(
  db: Database,
  event: ApplicationEventInput,
  policy: ResearchRunPolicy | null,
) {
  if (event.type !== "summary.published" || !event.resultId) {
    throw new WorkspaceError("conflict", "Automatic research requires an exact published Summary.");
  }

  const summaryId = event.resultId;

  const principal = { id: event.actorId, email: null };

  const scope = and(
    eq(summaryResearchTargets.workspaceId, event.workspaceId),
    eq(summaryResearchTargets.summaryId, summaryId),
  );

  // The first transaction is the durable boundary: retries never reconstruct a payload.
  try {
    await db.transaction(async (tx) => {
      const source = await loadSummaryResearchSource(tx, principal, event.workspaceId, summaryId);

      if (
        source.summary.noteId !== event.noteId ||
        source.summary.snapshotId !== source.reference.snapshotId
      ) {
        throw new WorkspaceError("conflict", "Summary event source does not match publication.");
      }

      const existing = await tx
        .select({ key: summaryResearchTargets.key })
        .from(summaryResearchTargets)
        .where(scope)
        .limit(1);

      if (existing.length) {
        return;
      }

      const personIds = source.reference.profiles.map((profile) => profile.personId);

      const contacts = personIds.length
        ? await tx
            .select({
              personId: contactDetails.personId,
              revision: contactDetails.revision,
            })
            .from(contactDetails)
            .where(
              and(
                eq(contactDetails.workspaceId, event.workspaceId),
                inArray(contactDetails.personId, personIds),
              ),
            )
            .for("share")
        : [];

      await tx
        .insert(summaryResearchTargets)
        .values(
          prepareSummaryResearchTargets(
            event.workspaceId,
            source,
            policy,
            new Map(contacts.map((contact) => [contact.personId, contact.revision])),
          ),
        )
        .onConflictDoNothing();
    });
  } catch (error) {
    if (
      !(error instanceof WorkspaceError) ||
      !["conflict", "not_found", "forbidden"].includes(error.code)
    ) {
      throw error;
    }

    await db.transaction(async (tx) => {
      // Soft-deleted/stale sources still retain the immutable publication row.
      const [summary] = await tx
        .select({ id: noteSummaries.id })
        .from(noteSummaries)
        .where(
          and(eq(noteSummaries.workspaceId, event.workspaceId), eq(noteSummaries.id, summaryId)),
        )
        .limit(1);

      if (summary) {
        await tx
          .insert(summaryResearchTargets)
          .values({
            workspaceId: event.workspaceId,
            summaryId,
            key: "coverage",
            kind: "coverage",
            status: "obsolete",
            reason: "Summary source is unavailable or stale.",
          })
          .onConflictDoNothing();
      }

      await tx
        .update(summaryResearchTargets)
        .set({ status: "obsolete", reason: "Summary source is unavailable or stale." })
        .where(and(scope, eq(summaryResearchTargets.status, "pending")));
    });

    return { status: "obsolete" as const };
  }

  if (!policy) {
    await db
      .update(summaryResearchTargets)
      .set({ status: "blocked", reason: "Automatic research or configured discovery is disabled." })
      .where(and(scope, eq(summaryResearchTargets.status, "pending")));

    return { status: "recorded" as const };
  }

  const assignments = await db
    .select()
    .from(summaryResearchTargets)
    .where(
      and(
        scope,
        eq(summaryResearchTargets.kind, "assignment"),
        eq(summaryResearchTargets.status, "pending"),
      ),
    );

  for (const assignment of assignments) {
    if (!assignment.payload || !assignment.policy) {
      throw new Error("Summary assignment is missing its pinned request.");
    }

    const payload = assignment.payload;

    const pinnedPolicy = assignment.policy;

    const affected = and(
      scope,
      inArray(summaryResearchTargets.key, [
        assignment.key,
        ...assignment.targetKeys.map((key) => `claim:${key}`),
      ]),
    );

    try {
      // Run receipt and ledger acknowledgement commit together. The repository
      // accepts the transaction and retains its source fence inside the savepoint.
      await db.transaction(async (tx) => {
        const run = await createResearchRunsRepository(tx).request(
          principal,
          payload,
          pinnedPolicy,
        );

        await tx
          .update(summaryResearchTargets)
          .set({ status: "admitted", runId: run.id, reason: null })
          .where(affected);
      });
    } catch (error) {
      if (
        !(error instanceof WorkspaceError) ||
        !["conflict", "not_found", "forbidden"].includes(error.code)
      ) {
        throw error;
      }

      // A concurrent acknowledged success must not be overwritten by rejection.
      await db
        .update(summaryResearchTargets)
        .set({
          status: "blocked",
          reason: "Research admission rejected the pinned source, identity or policy.",
        })
        .where(and(affected, eq(summaryResearchTargets.status, "pending")));
    }
  }

  return { status: "recorded" as const };
}
