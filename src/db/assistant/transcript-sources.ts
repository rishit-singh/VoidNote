import { and, eq, inArray, isNull } from "drizzle-orm";

import type { AssistantSource } from "../../contracts/assistant";
import { idSchema, WorkspaceError } from "../../contracts/workspace";
import {
  notes,
  processingRuns,
  recordings,
  transcriptSegments,
  transcriptUtterances,
} from "../schema";
import type { Transaction } from "./shared";

type Run = {
  id: string;
  noteId: string;
  recordingId: string;
  generation: number;
  materializedAt: Date | null;
};

type Span = { id: string; runId: string; start: number; end: number };

/** Owned by one publication transaction, populated only after complete graph
 * discovery/fencing. These are current rows, never a cross-turn citation cache.
 */
export type TranscriptSourceSnapshot = {
  notes: Set<string>;
  runs: Map<string, Run>;
  spans: Map<string, Span>;
};

export async function readTranscriptSources(
  tx: Transaction,
  workspaceId: string,
  sources: AssistantSource[],
): Promise<TranscriptSourceSnapshot | undefined> {
  const transcripts = sources.filter((source) => source.kind === "transcript");

  if (!transcripts.length) {
    return undefined;
  }

  const noteIds = new Set<string>();

  const runIds = new Set<string>();

  const passageIds = new Set<string>();

  for (const source of transcripts) {
    idSchema.parse(source.id);

    if (!source.noteId || !source.runId || !source.recordingId) {
      throw new WorkspaceError("conflict", "Transcript sources require their full scope");
    }

    noteIds.add(source.noteId);
    runIds.add(source.runId);
    passageIds.add(source.id);
  }

  // Note, run and recording lifecycle locks are already held by the complete
  // source fence. PK-scoped batches avoid reacquiring them per citation.
  const noteRows = await tx
    .select({ id: notes.id })
    .from(notes)
    .where(
      and(
        eq(notes.workspaceId, workspaceId),
        inArray(notes.id, [...noteIds]),
        isNull(notes.deletedAt),
      ),
    );

  const runs = await tx
    .select({
      id: processingRuns.id,
      noteId: processingRuns.noteId,
      recordingId: processingRuns.recordingId,
      generation: processingRuns.transcriptGeneration,
      materializedAt: processingRuns.correctionsMaterializedAt,
    })
    .from(processingRuns)
    .innerJoin(
      recordings,
      and(eq(recordings.workspaceId, workspaceId), eq(recordings.id, processingRuns.recordingId)),
    )
    .where(
      and(
        eq(processingRuns.workspaceId, workspaceId),
        inArray(processingRuns.id, [...runIds]),
        eq(processingRuns.status, "succeeded"),
        eq(recordings.status, "ready"),
        isNull(recordings.deletedAt),
      ),
    );

  const spans = await tx
    .select({
      id: transcriptSegments.id,
      runId: transcriptSegments.runId,
      start: transcriptSegments.startSeconds,
      end: transcriptSegments.endSeconds,
    })
    .from(transcriptSegments)
    .where(
      and(
        eq(transcriptSegments.workspaceId, workspaceId),
        inArray(transcriptSegments.runId, [...runIds]),
        inArray(transcriptSegments.id, [...passageIds]),
        eq(transcriptSegments.active, true),
      ),
    )
    .orderBy(transcriptSegments.id)
    .for("share");

  const snapshot: TranscriptSourceSnapshot = {
    notes: new Set(noteRows.map((row) => row.id)),
    runs: new Map(runs.map((run) => [run.id, run])),
    spans: new Map(spans.map((span) => [JSON.stringify([span.runId, span.id]), span])),
  };

  const unmaterialized = transcripts.filter(
    (source) =>
      snapshot.runs.get(source.runId!)?.materializedAt === null &&
      !snapshot.spans.has(JSON.stringify([source.runId, source.id])),
  );

  if (unmaterialized.length) {
    const utterances = await tx
      .select({
        id: transcriptUtterances.id,
        runId: transcriptUtterances.runId,
        start: transcriptUtterances.startSeconds,
        end: transcriptUtterances.endSeconds,
      })
      .from(transcriptUtterances)
      .where(
        and(
          eq(transcriptUtterances.workspaceId, workspaceId),
          inArray(transcriptUtterances.runId, [
            ...new Set(unmaterialized.map((source) => source.runId!)),
          ]),
          inArray(
            transcriptUtterances.id,
            unmaterialized.map((source) => source.id),
          ),
        ),
      );

    for (const span of utterances) {
      snapshot.spans.set(JSON.stringify([span.runId, span.id]), span);
    }
  }

  return snapshot;
}
