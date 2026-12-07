import { and, asc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";

import { idSchema, type Principal, WorkspaceError } from "../../contracts/workspace";
import type { Database } from "../repository";
import {
  notes,
  people,
  processingRuns,
  recordings,
  transcriptSegments,
  transcriptUtterances,
  workspaceMemberships,
  workspaces,
} from "../schema";
import { materializeTranscript } from "../transcript-correction-repository";

const inputSchema = z
  .object({
    noteId: idSchema,
    runId: idSchema.optional(),
    startSeconds: z.number().finite().min(0).max(7200).optional(),
    endSeconds: z.number().finite().nonnegative().max(7200).optional(),
    personId: idSchema.optional(),
    speakerLabel: z.string().trim().min(1).max(200).optional(),
    cursor: z.string().max(2000).optional(),
    limit: z.number().int().min(1).max(100).default(30),
  })
  .strict()
  .refine(
    (value) => !(value.personId !== undefined && value.speakerLabel !== undefined),
    "Use assigned personId or provider speakerLabel, not both.",
  )
  .refine(
    (value) =>
      value.startSeconds === undefined ||
      value.endSeconds === undefined ||
      value.endSeconds > value.startSeconds,
    "endSeconds must be greater than startSeconds.",
  );

type Input = z.infer<typeof inputSchema>;

type Cursor = { sequence: number; orderKey: string; id: string; generation: number };

function normalizedFilter(value: Input, workspaceId: string, selectedRunId: string): string {
  return JSON.stringify([
    "assistant-transcript-v1",
    workspaceId,
    value.noteId,
    selectedRunId,
    value.startSeconds ?? null,
    value.endSeconds ?? null,
    value.personId ?? null,
    value.speakerLabel ?? null,
  ]);
}

function encodeCursor(filter: string, cursor: Cursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ filter, ...cursor }));

  const binary = String.fromCharCode(...bytes);

  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(value: string | undefined, filter: string): Cursor | undefined {
  if (!value) {
    return undefined;
  }

  try {
    if (value.length > 2000 || !/^[A-Za-z0-9_-]+$/.test(value)) {
      throw new Error();
    }

    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");

    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");

    const binary = atob(padded);

    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));

    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      filter: string;
      sequence: number;
      orderKey: string;
      id: string;
      generation: number;
    };

    if (
      parsed.filter !== filter ||
      !Number.isSafeInteger(parsed.sequence) ||
      !Number.isSafeInteger(parsed.generation) ||
      !/^[01]*$/.test(parsed.orderKey) ||
      !z.uuid().safeParse(parsed.id).success
    ) {
      throw new Error();
    }

    return parsed;
  } catch {
    throw new WorkspaceError("invalid_cursor", "Invalid transcript evidence cursor.");
  }
}

/**
 * Reads a filtered, authorized transcript page. All predicates are applied in
 * SQL before ordering/limit, and a cursor is bound to filters plus generation.
 */
export async function readAssistantTranscriptEvidence(
  db: Database,
  principal: Principal,
  workspaceId: string,
  rawInput: unknown,
  maxBytes = Number.POSITIVE_INFINITY,
) {
  const input = inputSchema.parse(rawInput);

  idSchema.parse(workspaceId);
  idSchema.parse(principal.id);

  const read = (mode: "share" | "update") =>
    db.transaction(async (tx) => {
      const [member] = await tx
        .select({ id: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
        .where(
          and(
            eq(workspaceMemberships.workspaceId, workspaceId),
            eq(workspaceMemberships.userId, principal.id),
            isNull(workspaceMemberships.revokedAt),
            isNull(workspaces.deletedAt),
          ),
        )
        .for("share", { of: [workspaceMemberships, workspaces] })
        .limit(1);

      if (!member) {
        throw new WorkspaceError("forbidden", "Workspace access denied.");
      }

      const [note] = await tx
        .select({ id: notes.id })
        .from(notes)
        .where(
          and(
            eq(notes.workspaceId, workspaceId),
            eq(notes.id, input.noteId),
            isNull(notes.deletedAt),
          ),
        )
        .for("share")
        .limit(1);

      if (!note) {
        throw new WorkspaceError("not_found", "Note is unavailable.");
      }

      const [run] = await tx
        .select({
          id: processingRuns.id,
          recordingId: processingRuns.recordingId,
          generation: processingRuns.transcriptGeneration,
          correctionsMaterializedAt: processingRuns.correctionsMaterializedAt,
        })
        .from(processingRuns)
        .innerJoin(
          recordings,
          and(
            eq(recordings.workspaceId, processingRuns.workspaceId),
            eq(recordings.noteId, processingRuns.noteId),
            eq(recordings.id, processingRuns.recordingId),
            eq(recordings.status, "ready"),
            isNull(recordings.deletedAt),
          ),
        )
        .where(
          and(
            eq(processingRuns.workspaceId, workspaceId),
            eq(processingRuns.noteId, input.noteId),
            eq(processingRuns.status, "succeeded"),
            input.runId ? eq(processingRuns.id, input.runId) : undefined,
          ),
        )
        .orderBy(sql`${processingRuns.createdAt} desc`, sql`${processingRuns.id} desc`)
        .for(mode, { of: [processingRuns] })
        .limit(1);

      if (!run) {
        throw new WorkspaceError("not_found", "Finalized transcript is unavailable.");
      }

      const [recording] = await tx
        .select({ id: recordings.id })
        .from(recordings)
        .where(
          and(
            eq(recordings.workspaceId, workspaceId),
            eq(recordings.noteId, input.noteId),
            eq(recordings.id, run.recordingId),
            eq(recordings.status, "ready"),
            isNull(recordings.deletedAt),
          ),
        )
        .for("share")
        .limit(1);

      if (!recording) {
        throw new WorkspaceError("not_found", "Finalized transcript is unavailable.");
      }

      // Bind implicit-latest-run pagination to the selected run, not merely the
      // caller's omission of runId. A newer run may have the same generation and
      // ordering keys; accepting that cursor would mix transcript versions.
      const filterIdentity = normalizedFilter(input, workspaceId, run.id);

      const cursor = decodeCursor(input.cursor, filterIdentity);

      if (cursor && cursor.generation !== run.generation) {
        throw new WorkspaceError("conflict", "Transcript changed; restart the filtered read.");
      }

      if (!run.correctionsMaterializedAt) {
        if (mode === "share") {
          return null;
        }

        await materializeTranscript(tx, { ...run, workspaceId });
      }

      const rows = await tx
        .select({
          id: transcriptSegments.id,
          sourceUtteranceId: transcriptSegments.sourceUtteranceId,
          revision: transcriptSegments.revision,
          attributionRevision: transcriptSegments.attributionRevision,
          sequence: transcriptSegments.sequence,
          orderKey: transcriptSegments.orderKey,
          startSeconds: transcriptSegments.startSeconds,
          endSeconds: transcriptSegments.endSeconds,
          text: transcriptSegments.text,
          personId: transcriptSegments.personId,
          speakerLabel: transcriptUtterances.speakerLabel,
          personName: people.displayName,
        })
        .from(transcriptSegments)
        .innerJoin(
          transcriptUtterances,
          and(
            eq(transcriptUtterances.workspaceId, transcriptSegments.workspaceId),
            eq(transcriptUtterances.runId, transcriptSegments.runId),
            eq(transcriptUtterances.id, transcriptSegments.sourceUtteranceId),
          ),
        )
        .leftJoin(
          people,
          and(
            eq(people.workspaceId, transcriptSegments.workspaceId),
            eq(people.id, transcriptSegments.personId),
            isNull(people.deletedAt),
          ),
        )
        .where(
          and(
            eq(transcriptSegments.workspaceId, workspaceId),
            eq(transcriptSegments.runId, run.id),
            eq(transcriptSegments.active, true),
            input.startSeconds !== undefined
              ? gt(transcriptSegments.endSeconds, input.startSeconds)
              : undefined,
            input.endSeconds !== undefined
              ? lt(transcriptSegments.startSeconds, input.endSeconds)
              : undefined,
            input.personId ? eq(transcriptSegments.personId, input.personId) : undefined,
            input.speakerLabel
              ? eq(transcriptUtterances.speakerLabel, input.speakerLabel)
              : undefined,
            cursor
              ? sql`(${transcriptSegments.sequence}, ${transcriptSegments.orderKey}, ${transcriptSegments.id}) > (${cursor.sequence}, ${cursor.orderKey}, ${cursor.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(
          asc(transcriptSegments.sequence),
          asc(transcriptSegments.orderKey),
          asc(transcriptSegments.id),
        )
        .limit(input.limit + 1);

      const page = rows.slice(0, input.limit);

      // The held run fence pins this generation through every page projection.
      const sources = page.map((item) => ({
        kind: "transcript" as const,
        id: item.id,
        label: `${item.personName ?? item.speakerLabel} · ${Math.floor(item.startSeconds)}s`,
        revision: run.generation,
        noteId: input.noteId,
        recordingId: run.recordingId,
        runId: run.id,
        startSeconds: item.startSeconds,
        endSeconds: item.endSeconds,
        segmentRevision: item.revision,
        attributionRevision: item.attributionRevision,
        sourceUtteranceId: item.sourceUtteranceId,
      }));

      const passages = page.map((item) => ({
        id: item.id,
        sourceUtteranceId: item.sourceUtteranceId,
        personId: item.personId,
        speakerLabel: item.speakerLabel,
        personName: item.personName,
        revision: item.revision,
        attributionRevision: item.attributionRevision,
        startSeconds: item.startSeconds,
        endSeconds: item.endSeconds,
        text: item.text.slice(0, 3000),
        truncated: item.text.length > 3000,
      }));

      const cursors = page.map((item) =>
        encodeCursor(filterIdentity, {
          sequence: item.sequence,
          orderKey: item.orderKey,
          id: item.id,
          generation: run.generation,
        }),
      );

      let count = page.length;

      while (count > 1) {
        const candidate = {
          appliedFilters: {
            noteId: input.noteId,
            runId: run.id,
            ...(input.startSeconds !== undefined ? { startSeconds: input.startSeconds } : {}),
            ...(input.endSeconds !== undefined ? { endSeconds: input.endSeconds } : {}),
            ...(input.personId ? { personId: input.personId } : {}),
            ...(input.speakerLabel ? { speakerLabel: input.speakerLabel } : {}),
          },
          generation: run.generation,
          passages: passages.slice(0, count),
          sources: sources.slice(0, count),
          coverage: "partial-page" as const,
          nextCursor: cursors[count - 1],
        };

        if (new TextEncoder().encode(JSON.stringify(candidate)).byteLength <= maxBytes) {
          break;
        }

        count = Math.max(1, Math.floor(count / 2));
      }

      if (count === 1 && Number.isFinite(maxBytes)) {
        const firstPassage = passages[0]!;

        let low = 0;

        let high = firstPassage.text.length;

        while (low < high) {
          const length = Math.ceil((low + high) / 2);

          const candidate = {
            appliedFilters: {
              noteId: input.noteId,
              runId: run.id,
              ...(input.startSeconds !== undefined ? { startSeconds: input.startSeconds } : {}),
              ...(input.endSeconds !== undefined ? { endSeconds: input.endSeconds } : {}),
              ...(input.personId ? { personId: input.personId } : {}),
              ...(input.speakerLabel ? { speakerLabel: input.speakerLabel } : {}),
            },
            generation: run.generation,
            passages: [
              { ...firstPassage, text: firstPassage.text.slice(0, length), truncated: true },
            ],
            sources: sources.slice(0, 1),
            coverage: "partial-page" as const,
            nextCursor: cursors[0],
          };

          if (new TextEncoder().encode(JSON.stringify(candidate)).byteLength <= maxBytes) {
            low = length;
          } else {
            high = length - 1;
          }
        }

        if (low < firstPassage.text.length) {
          passages[0] = {
            ...firstPassage,
            text: firstPassage.text.slice(0, low),
            truncated: true,
          };
        }
      }

      const hasMore = rows.length > input.limit || count < page.length;

      return {
        appliedFilters: {
          noteId: input.noteId,
          runId: run.id,
          ...(input.startSeconds !== undefined ? { startSeconds: input.startSeconds } : {}),
          ...(input.endSeconds !== undefined ? { endSeconds: input.endSeconds } : {}),
          ...(input.personId ? { personId: input.personId } : {}),
          ...(input.speakerLabel ? { speakerLabel: input.speakerLabel } : {}),
        },
        generation: run.generation,
        passages: passages.slice(0, count),
        sources: sources.slice(0, count),
        coverage: hasMore ? "partial-page" : cursor ? "final-page" : "complete",
        nextCursor: hasMore ? cursors[count - 1] : null,
      };
    });

  // Never upgrade a held shared run lock. A cold fallback reselects the run and
  // revalidates filters/generation and lifecycle under its own transaction.
  return (await read("share")) ?? (await read("update"))!;
}
