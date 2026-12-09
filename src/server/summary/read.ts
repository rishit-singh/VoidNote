import "server-only";

import { getCloudflareContext } from "@opennextjs/cloudflare";

import { readSummarySnapshot } from "../../ai/context";
import { readSummaryPolicy } from "../../config/summary";
import analysis from "../../db/analysis";
import { withDatabase } from "../../db/client";
import { readSummaryResearchStatus } from "../../db/research";
import type { JobInput, NoteInput, SummaryScope } from "./types";

function overview(input: NoteInput) {
  const { env } = getCloudflareContext();
  const canGenerate = readSummaryPolicy(env) !== null;

  return withDatabase((db) => analysis.create(db).read.overview({ ...input, canGenerate }));
}

function history(input: NoteInput & { cursor?: string | undefined; limit: number }) {
  return withDatabase((db) => analysis.create(db).read.history(input));
}

function status(input: JobInput) {
  return withDatabase((db) => analysis.create(db).read.status(input));
}

function result(input: JobInput) {
  return withDatabase((db) => analysis.create(db).read.result(input));
}

async function evidence(input: JobInput) {
  const snapshot = await withDatabase((db) => analysis.create(db).read.evidence(input));
  const { env } = getCloudflareContext();
  const context = await readSummarySnapshot(
    env.RECORDING_ARTIFACTS,
    input.workspaceId,
    input.jobId,
    snapshot.reference,
    snapshot.maxContextBytes,
  );

  return { snapshotId: context.snapshotId, source: context.source, passages: context.passages };
}

async function citationIndex(input: JobInput) {
  const snapshot = await evidence(input);

  return {
    snapshotId: snapshot.snapshotId,
    source: snapshot.source,
    citations: snapshot.passages.map(({ evidenceId, startSeconds }) => ({
      evidenceId,
      startSeconds,
    })),
  };
}

function researchStatus(input: SummaryScope & { summaryId: string }) {
  return withDatabase((db) =>
    readSummaryResearchStatus(db, input.principal, input.workspaceId, input.summaryId),
  );
}

const read = { overview, history, status, result, evidence, citationIndex, researchStatus };

export default read;
