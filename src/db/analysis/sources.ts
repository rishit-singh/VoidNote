import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";

import { idSchema, WorkspaceError } from "../../contracts/workspace";
import type { Database } from "../repository";
import { analysisJobs, notes, noteSummaries, people, processingRuns, recordings } from "../schema";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

type SourceInput = { tx: Transaction; workspaceId: string; jobId: string; noteId: string };

const contextSchema = z.object({
  source: z.object({
    noteId: idSchema,
    recordingId: idSchema,
    runId: idSchema,
    generation: z.number().int().positive(),
  }),
  noteRevision: z.number().int().positive(),
  profiles: z.array(z.object({ personId: idSchema, revision: z.number().int().positive() })),
});

/** Discovery conveys identities, never authorization or permission to publish.
 * The caller must fence the graph and validate again in this same transaction.
 */
async function discover({ tx, workspaceId, jobId, noteId }: SourceInput) {
  idSchema.parse(jobId);
  idSchema.parse(noteId);

  const [summary] = await tx
    .select({
      id: noteSummaries.id,
      version: noteSummaries.version,
      status: analysisJobs.status,
      context: analysisJobs.context,
      jobRunId: analysisJobs.runId,
      jobNoteId: analysisJobs.noteId,
    })
    .from(noteSummaries)
    .innerJoin(
      analysisJobs,
      and(
        eq(analysisJobs.workspaceId, noteSummaries.workspaceId),
        eq(analysisJobs.id, noteSummaries.jobId),
      ),
    )
    .where(
      and(
        eq(noteSummaries.workspaceId, workspaceId),
        eq(noteSummaries.jobId, jobId),
        eq(noteSummaries.noteId, noteId),
      ),
    )
    .limit(1);

  if (!summary || summary.status !== "succeeded" || !summary.context) {
    throw new WorkspaceError("not_found", "Saved Summary source is unavailable.");
  }

  const context = contextSchema.parse(summary.context);

  if (
    context.source.noteId !== noteId ||
    summary.jobNoteId !== noteId ||
    summary.jobRunId !== context.source.runId
  ) {
    throw new WorkspaceError("conflict", "Saved Summary dependencies have changed.");
  }

  return { summaryId: summary.id, version: summary.version, context };
}

async function validate(input: SourceInput) {
  const { tx, workspaceId, jobId, noteId } = input;
  const discovered = await discover(input);
  const { context } = discovered;

  const [note] = await tx
    .select({ revision: notes.revision })
    .from(notes)
    .where(and(eq(notes.workspaceId, workspaceId), eq(notes.id, noteId), isNull(notes.deletedAt)))
    .for("share")
    .limit(1);

  if (!note) {
    throw new WorkspaceError("not_found", "Note not found");
  }

  // Match Summary execution: run -> recording -> job/saved result -> profiles.
  const [run] = await tx
    .select({
      generation: processingRuns.transcriptGeneration,
      noteId: processingRuns.noteId,
      recordingId: processingRuns.recordingId,
      status: processingRuns.status,
    })
    .from(processingRuns)
    .where(
      and(eq(processingRuns.workspaceId, workspaceId), eq(processingRuns.id, context.source.runId)),
    )
    .for("share")
    .limit(1);
  const [recording] = await tx
    .select({ id: recordings.id })
    .from(recordings)
    .where(
      and(
        eq(recordings.workspaceId, workspaceId),
        eq(recordings.id, context.source.recordingId),
        eq(recordings.noteId, noteId),
        eq(recordings.status, "ready"),
        isNull(recordings.deletedAt),
      ),
    )
    .for("share")
    .limit(1);

  await tx
    .select({ id: analysisJobs.id })
    .from(analysisJobs)
    .where(and(eq(analysisJobs.workspaceId, workspaceId), eq(analysisJobs.id, jobId)))
    .for("share");
  await tx
    .select({ id: noteSummaries.id })
    .from(noteSummaries)
    .where(
      and(eq(noteSummaries.workspaceId, workspaceId), eq(noteSummaries.id, discovered.summaryId)),
    )
    .for("share");

  const current = await discover(input);

  // Do not acquire a newly discovered earlier-class lock while holding a job.
  // Publication's outer graph revalidation/retry handles mutable discovery.
  if (
    JSON.stringify(current) !== JSON.stringify(discovered) ||
    context.noteRevision !== note.revision
  ) {
    throw new WorkspaceError("conflict", "Saved Summary dependencies have changed.");
  }

  if (
    !run ||
    !recording ||
    run.status !== "succeeded" ||
    run.noteId !== noteId ||
    run.recordingId !== context.source.recordingId ||
    run.generation !== context.source.generation
  ) {
    throw new WorkspaceError("conflict", "Saved Summary transcript has changed.");
  }

  if (context.profiles.length) {
    const rows = await tx
      .select({ id: people.id, revision: people.revision, deletedAt: people.deletedAt })
      .from(people)
      .where(
        and(
          eq(people.workspaceId, workspaceId),
          inArray(
            people.id,
            context.profiles.map((profile) => profile.personId),
          ),
        ),
      )
      .orderBy(people.id)
      .for("share");

    if (
      rows.length !== context.profiles.length ||
      rows.some(
        (row) =>
          row.deletedAt !== null ||
          context.profiles.find((profile) => profile.personId === row.id)?.revision !==
            row.revision,
      )
    ) {
      throw new WorkspaceError("conflict", "Saved Summary profile sources have changed.");
    }
  }

  return current.version;
}

const sources = { discover, validate };

export default sources;
