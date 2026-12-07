import { and, desc, eq, sql } from "drizzle-orm";

import { contextReferenceSchema } from "../../ai/context";
import { summaryPolicySchema } from "../../ai/runtime";
import type { SummaryHistory, SummaryOverview } from "../../contracts/analysis";
import { summaryResearchTargetsSchema } from "../../contracts/analysis/research-targets";
import { idSchema, type Principal, WorkspaceError } from "../../contracts/workspace";
import type { Database } from "../repository";
import { analysisJobs, notes, noteSummaries, people, processingRuns, recordings } from "../schema";
import { publicJob, publicSummary } from "./dto";
import { membershipError, type Transaction } from "./lifecycle";

export type SummaryReadScope = {
  principal: Principal;
  workspaceId: string;
};

export type SummaryJobInput = SummaryReadScope & { jobId: string };
export type SummaryNoteInput = SummaryReadScope & { noteId: string };
export type SummaryHistoryInput = SummaryNoteInput & { cursor?: string | undefined; limit: number };

const jobColumns = {
  id: analysisJobs.id,
  commandId: analysisJobs.commandId,
  noteId: analysisJobs.noteId,
  status: analysisJobs.status,
  source: analysisJobs.source,
  error: analysisJobs.error,
  createdAt: analysisJobs.createdAt,
  updatedAt: analysisJobs.updatedAt,
};

const summaryColumns = {
  id: noteSummaries.id,
  noteId: noteSummaries.noteId,
  jobId: noteSummaries.jobId,
  version: noteSummaries.version,
  snapshotId: noteSummaries.snapshotId,
  source: noteSummaries.source,
  analysis: noteSummaries.analysis,
  provenance: noteSummaries.provenance,
  createdAt: noteSummaries.createdAt,
};

async function authorize(tx: Transaction, input: SummaryReadScope) {
  const denied = await membershipError(tx, input.principal, input.workspaceId);
  if (denied) {
    throw denied;
  }
}

async function noteFence(tx: Transaction, workspaceId: string, noteId: string) {
  const [note] = await tx
    .select({ deletedAt: notes.deletedAt })
    .from(notes)
    .where(and(eq(notes.workspaceId, workspaceId), eq(notes.id, idSchema.parse(noteId))))
    .for("share")
    .limit(1);
  if (!note || note.deletedAt) {
    throw new WorkspaceError("not_found", "Note is unavailable.");
  }
}

/** Discover immutable ownership, then protect lifecycle rows only. Publication and
 * transcript-generation updates are read through MVCC, never through writer locks. */
async function jobFences(tx: Transaction, input: SummaryJobInput) {
  const [identity] = await tx
    .select({ noteId: analysisJobs.noteId, recordingId: processingRuns.recordingId })
    .from(analysisJobs)
    .leftJoin(
      processingRuns,
      and(
        eq(processingRuns.workspaceId, analysisJobs.workspaceId),
        eq(processingRuns.id, analysisJobs.runId),
        eq(processingRuns.noteId, analysisJobs.noteId),
      ),
    )
    .where(
      and(
        eq(analysisJobs.workspaceId, input.workspaceId),
        eq(analysisJobs.id, idSchema.parse(input.jobId)),
      ),
    )
    .limit(1);
  if (!identity) {
    throw new WorkspaceError("not_found", "Analysis job is unavailable.");
  }

  await noteFence(tx, input.workspaceId, identity.noteId);
  if (!identity.recordingId) {
    throw new WorkspaceError("not_found", "Finalized recording transcript is unavailable.");
  }

  const [recording] = await tx
    .select({ deletedAt: recordings.deletedAt, status: recordings.status })
    .from(recordings)
    .where(
      and(
        eq(recordings.workspaceId, input.workspaceId),
        eq(recordings.noteId, identity.noteId),
        eq(recordings.id, identity.recordingId),
      ),
    )
    .for("share")
    .limit(1);
  if (!recording || recording.deletedAt || recording.status !== "ready") {
    throw new WorkspaceError("not_found", "Finalized recording transcript is unavailable.");
  }
}

const runJoin = and(
  eq(processingRuns.workspaceId, analysisJobs.workspaceId),
  eq(processingRuns.id, analysisJobs.runId),
  eq(processingRuns.noteId, analysisJobs.noteId),
);
const summaryJoin = and(
  eq(noteSummaries.workspaceId, analysisJobs.workspaceId),
  eq(noteSummaries.jobId, analysisJobs.id),
);
const jobScope = (input: SummaryJobInput) =>
  and(eq(analysisJobs.workspaceId, input.workspaceId), eq(analysisJobs.id, input.jobId));

function requireTranscript(run: { status: string; generation: number } | undefined) {
  if (!run || run.status !== "succeeded" || run.generation <= 0) {
    throw new WorkspaceError("not_found", "Finalized recording transcript is unavailable.");
  }
}

// Freshness describes the same statement snapshot as the saved result. Historical
// evidence remains readable when a run, note or profile revision has changed.
const referenceCurrent = sql<boolean>`coalesce(
  ${analysisJobs.context}->>'snapshotId' = ${analysisJobs.id}::text
  and ${analysisJobs.context}->'source' = ${analysisJobs.source}
  and (${analysisJobs.context}->>'noteRevision')::integer = ${notes.revision}
  and ${analysisJobs.source}->>'runId' = ${processingRuns.id}::text
  and ${analysisJobs.source}->>'recordingId' = ${processingRuns.recordingId}::text
  and ${analysisJobs.source}->>'noteId' = ${processingRuns.noteId}::text
  and (${analysisJobs.source}->>'generation')::integer = ${processingRuns.transcriptGeneration}
  and not exists (
    select 1
    from jsonb_array_elements(${analysisJobs.context}->'profiles') as profile
    left join ${people}
      on ${people.workspaceId} = ${analysisJobs.workspaceId}
      and ${people.id} = (profile->>'personId')::uuid
    where ${people.id} is null or ${people.deletedAt} is not null
      or ${people.revision} <> (profile->>'revision')::integer
  ), false)`;

/** Historical research reads use the manifest, never current publication validation.
 * The caller retains this transaction for its admission-ledger projection. */
export async function readSummaryResearchManifest(
  tx: Transaction,
  input: SummaryReadScope & { summaryId: string },
) {
  await authorize(tx, input);
  const [identity] = await tx
    .select({ jobId: noteSummaries.jobId })
    .from(noteSummaries)
    .where(
      and(
        eq(noteSummaries.workspaceId, input.workspaceId),
        eq(noteSummaries.id, idSchema.parse(input.summaryId)),
      ),
    )
    .limit(1);
  if (!identity) {
    throw new WorkspaceError("not_found", "Summary is unavailable.");
  }

  await jobFences(tx, { ...input, jobId: identity.jobId });
  const [row] = await tx
    .select({
      manifest: noteSummaries.researchTargets,
      status: processingRuns.status,
      generation: processingRuns.transcriptGeneration,
    })
    .from(noteSummaries)
    .innerJoin(analysisJobs, summaryJoin)
    .innerJoin(processingRuns, runJoin)
    .where(
      and(eq(noteSummaries.workspaceId, input.workspaceId), eq(noteSummaries.id, input.summaryId)),
    )
    .limit(1);
  requireTranscript(row);

  return row!.manifest ? summaryResearchTargetsSchema.parse(row!.manifest) : null;
}

export default function createRead(db: Database) {
  return {
    async overview(input: SummaryNoteInput & { canGenerate: boolean }): Promise<SummaryOverview> {
      return db.transaction(async (tx) => {
        await authorize(tx, input);
        await noteFence(tx, input.workspaceId, input.noteId);
        const latestJob = tx
          .select(jobColumns)
          .from(analysisJobs)
          .where(
            and(
              eq(analysisJobs.workspaceId, input.workspaceId),
              eq(analysisJobs.noteId, input.noteId),
            ),
          )
          .orderBy(desc(analysisJobs.createdAt), desc(analysisJobs.id))
          .limit(1)
          .as("latest_job");
        const latestSummary = tx
          .select({ jobId: noteSummaries.jobId })
          .from(noteSummaries)
          .where(
            and(
              eq(noteSummaries.workspaceId, input.workspaceId),
              eq(noteSummaries.noteId, input.noteId),
            ),
          )
          .orderBy(desc(noteSummaries.version))
          .limit(1)
          .as("latest_summary");
        const [row] = await tx
          .select({
            job: {
              id: latestJob.id,
              commandId: latestJob.commandId,
              noteId: latestJob.noteId,
              status: latestJob.status,
              source: latestJob.source,
              error: latestJob.error,
              createdAt: latestJob.createdAt,
              updatedAt: latestJob.updatedAt,
            },
            resultId: noteSummaries.id,
            summaryJobId: latestSummary.jobId,
            available: sql<boolean>`exists (
              select 1 from ${processingRuns}
              inner join ${recordings}
                on ${recordings.workspaceId} = ${processingRuns.workspaceId}
                and ${recordings.id} = ${processingRuns.recordingId}
                and ${recordings.noteId} = ${processingRuns.noteId}
              where ${processingRuns.workspaceId} = ${input.workspaceId}
                and ${processingRuns.noteId} = ${input.noteId}
                and ${processingRuns.status} = 'succeeded'
                and ${processingRuns.transcriptGeneration} > 0
                and ${recordings.deletedAt} is null and ${recordings.status} = 'ready'
            )`,
          })
          .from(notes)
          .leftJoinLateral(latestJob, sql`true`)
          .leftJoinLateral(latestSummary, sql`true`)
          .leftJoin(
            noteSummaries,
            and(
              eq(noteSummaries.workspaceId, input.workspaceId),
              eq(noteSummaries.jobId, latestJob.id),
              eq(latestJob.status, "succeeded"),
            ),
          )
          .where(and(eq(notes.workspaceId, input.workspaceId), eq(notes.id, input.noteId)));
        const available = row!.available;

        return {
          latestJob: row!.job ? publicJob(row!.job, row!.resultId) : null,
          latestSummaryJobId: row!.summaryJobId ?? null,
          canGenerate: input.canGenerate && available,
          unavailableReason: !input.canGenerate
            ? "Summary generation is disabled."
            : available
              ? null
              : "A finalized transcript is required.",
        };
      });
    },

    async history(input: SummaryHistoryInput): Promise<SummaryHistory> {
      return db.transaction(async (tx) => {
        await authorize(tx, input);
        await noteFence(tx, input.workspaceId, input.noteId);
        let beforeVersion: number | undefined;
        if (input.cursor) {
          const match = /^(\d+):([0-9a-f-]{36})$/i.exec(input.cursor);
          if (!match) {
            throw new WorkspaceError("invalid_cursor", "Invalid summary history cursor.");
          }

          beforeVersion = Number(match[1]);
          const [cursorRow] = await tx
            .select({ version: noteSummaries.version })
            .from(noteSummaries)
            .where(
              and(
                eq(noteSummaries.workspaceId, input.workspaceId),
                eq(noteSummaries.noteId, input.noteId),
                eq(noteSummaries.version, beforeVersion),
                eq(noteSummaries.jobId, match[2]!),
              ),
            )
            .limit(1);
          if (!cursorRow) {
            throw new WorkspaceError("invalid_cursor", "Summary history cursor is unavailable.");
          }
        }

        const rows = await tx
          .select({
            jobId: noteSummaries.jobId,
            version: noteSummaries.version,
            createdAt: noteSummaries.createdAt,
          })
          .from(noteSummaries)
          .where(
            and(
              eq(noteSummaries.workspaceId, input.workspaceId),
              eq(noteSummaries.noteId, input.noteId),
              beforeVersion === undefined
                ? undefined
                : sql`${noteSummaries.version} < ${beforeVersion}`,
            ),
          )
          .orderBy(desc(noteSummaries.version), desc(noteSummaries.jobId))
          .limit(input.limit + 1);
        const items = rows.slice(0, input.limit).map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        }));
        const last = items.at(-1);

        return {
          items,
          nextCursor: rows.length > input.limit && last ? `${last.version}:${last.jobId}` : null,
        };
      });
    },

    async status(input: SummaryJobInput) {
      return db.transaction(async (tx) => {
        await authorize(tx, input);
        await jobFences(tx, input);
        const [row] = await tx
          .select({
            job: jobColumns,
            resultId: noteSummaries.id,
            status: processingRuns.status,
            generation: processingRuns.transcriptGeneration,
          })
          .from(analysisJobs)
          .innerJoin(processingRuns, runJoin)
          .leftJoin(noteSummaries, and(summaryJoin, eq(analysisJobs.status, "succeeded")))
          .where(jobScope(input))
          .limit(1);
        requireTranscript(row);

        return publicJob(row!.job, row!.resultId);
      });
    },

    async result(input: SummaryJobInput) {
      return db.transaction(async (tx) => {
        await authorize(tx, input);
        await jobFences(tx, input);
        const [row] = await tx
          .select({
            summary: summaryColumns,
            jobStatus: analysisJobs.status,
            status: processingRuns.status,
            generation: processingRuns.transcriptGeneration,
            current: referenceCurrent,
          })
          .from(analysisJobs)
          .innerJoin(processingRuns, runJoin)
          .innerJoin(
            notes,
            and(eq(notes.workspaceId, analysisJobs.workspaceId), eq(notes.id, analysisJobs.noteId)),
          )
          .leftJoin(noteSummaries, summaryJoin)
          .where(jobScope(input))
          .limit(1);
        requireTranscript(row);
        if (!row!.summary || row!.jobStatus !== "succeeded") {
          throw new WorkspaceError("not_found", "Summary is not available.");
        }

        return {
          summary: publicSummary(row!.summary),
          freshness: row!.current ? ("current" as const) : ("stale" as const),
        };
      });
    },

    async evidence(input: SummaryJobInput) {
      return db.transaction(async (tx) => {
        await authorize(tx, input);
        await jobFences(tx, input);
        const [row] = await tx
          .select({
            reference: analysisJobs.context,
            maxContextBytes: sql<unknown>`${analysisJobs.policy}->'maxContextBytes'`,
            summaryId: noteSummaries.id,
            jobStatus: analysisJobs.status,
            status: processingRuns.status,
            generation: processingRuns.transcriptGeneration,
          })
          .from(analysisJobs)
          .innerJoin(processingRuns, runJoin)
          .leftJoin(noteSummaries, summaryJoin)
          .where(jobScope(input))
          .limit(1);
        requireTranscript(row);
        if (row!.jobStatus !== "succeeded" || !row!.reference || !row!.summaryId) {
          throw new WorkspaceError("not_found", "Saved summary evidence is not available.");
        }

        return {
          reference: contextReferenceSchema.parse(row!.reference),
          maxContextBytes: summaryPolicySchema.shape.maxContextBytes.parse(row!.maxContextBytes),
        };
      });
    },
  };
}
