import type { z } from "zod";

import type { EvidencePassage, SavedSummary, SummaryAnalysis } from "../../../contracts/analysis";
import type { AssistantArtifactListItem, AssistantSource } from "../../../contracts/assistant";
import { type Principal, WorkspaceError } from "../../../contracts/workspace";
import { createAnalysisRepository } from "../../../db/analysis";
import { createAssistantRepository } from "../../../db/assistant";
import { readSummarySnapshot, type SummaryContext } from "../../context";
import { withJobDatabase } from "../../jobs";
import type { assistantNoteReadSchemaV9 } from "../tools/index";

type Selection = z.infer<typeof assistantNoteReadSchemaV9>;

type SummaryResult = { summary: SavedSummary; freshness: "current" | "stale" };

type SelectedItem = { id: string; value: unknown };

type Quote = { quoteId: string; evidenceId: string; quote: string };

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/** IDs are immutable paths within one saved Summary, never model-authored quotes. */
function summaryValue(value: unknown, path: string, quotes: Quote[]): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) => summaryValue(item, `${path}.${index}`, quotes));
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  if ("evidenceId" in value && "quote" in value) {
    const quote = value as { evidenceId: string; quote: string };

    quotes.push({ quoteId: path, ...quote });

    return { quoteId: path, evidenceId: quote.evidenceId };
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      summaryValue(child, `${path}.${key}`, quotes),
    ]),
  );
}

function summaryItems(analysis: SummaryAnalysis, sections: Array<keyof SummaryAnalysis>) {
  const quotes: Quote[] = [];

  const items: SelectedItem[] = [];

  for (const section of [...new Set(sections)]) {
    const value = analysis[section];

    const entries = Array.isArray(value)
      ? value.map((item, index) => ({ id: `${section}.${index}`, value: item }))
      : Object.entries(value).flatMap(([key, children]) =>
          children.map((item: unknown, index: number) => ({
            id: `${section}.${key}.${index}`,
            value: item,
          })),
        );

    for (const entry of entries) {
      items.push({ id: entry.id, value: summaryValue(entry.value, entry.id, quotes) });
    }
  }

  return { items, quotes };
}

/** Fit whole items, never clipped quotations. An oversized item advances the offset
 * with explicit omission metadata, so it cannot trap the caller on the same page. */
export function selectedAssistantPage<T extends SelectedItem, M extends Record<string, unknown>>(
  items: T[],
  input: { offset: number; limit: number },
  maxBytes: number,
  metadata: M,
  sourcesFor: (items: T[]) => AssistantSource[] = () => [],
) {
  const selected: T[] = [];

  const omittedItemIds: string[] = [];

  let end = Math.min(input.offset, items.length);

  const result = () => ({
    ...metadata,
    items: [...selected],
    offset: input.offset,
    nextOffset: end < items.length ? end : null,
    totalItems: items.length,
    omittedItemIds: [...omittedItemIds],
    coverage: omittedItemIds.length
      ? "omitted-oversized"
      : end < items.length
        ? "partial-page"
        : input.offset
          ? "final-page"
          : "complete-selection",
    sources: sourcesFor(selected),
  });

  if (bytes(result()) > maxBytes) {
    throw new WorkspaceError("conflict", "Selected evidence metadata exceeds the tool budget.");
  }

  while (end < items.length && end - input.offset < input.limit) {
    const item = items[end]!;

    selected.push(item);
    end += 1;

    if (bytes(result()) <= maxBytes) {
      continue;
    }

    selected.pop();
    end -= 1;

    if (selected.length) {
      break;
    }

    omittedItemIds.push(item.id);
    end += 1;

    if (bytes(result()) > maxBytes) {
      throw new WorkspaceError("conflict", "Selected evidence omissions exceed the tool budget.");
    }
  }

  return result();
}

function summaryMetadata(result: SummaryResult) {
  const saved = result.summary;

  const summary = {
    id: saved.id,
    noteId: saved.noteId,
    jobId: saved.jobId,
    version: saved.version,
    snapshotId: saved.snapshotId,
    source: saved.source,
    provenance: saved.provenance,
    createdAt: saved.createdAt,
  };

  return {
    summary,
    summaryJobId: summary.jobId,
    freshness: result.freshness,
    evidenceScope: "saved-summary",
    currentTranscript: false,
  };
}

function staleSummaryResult(summary: SavedSummary) {
  return {
    summary: { jobId: summary.jobId, version: summary.version },
    summaryJobId: summary.jobId,
    freshness: "stale" as const,
    unavailable: "stale_summary",
    guidance:
      "Use current filtered transcript_read evidence. Historical Summary content was not read.",
    items: [],
    sources: [],
    nextOffset: null,
    coverage: "unavailable",
  };
}

function summarySource(summary: SavedSummary): AssistantSource {
  return {
    kind: "summary",
    id: summary.jobId,
    noteId: summary.noteId,
    revision: summary.version,
    label: `Saved Summary v${summary.version}`,
  };
}

export function selectAssistantSummary(
  result: SummaryResult | null,
  input: Selection,
  maxBytes: number,
) {
  const sections = [...new Set(input.summarySections ?? ["quickSummary" as const])];

  if (!result) {
    return {
      summary: null,
      freshness: "unavailable",
      items: [],
      sources: [],
      nextOffset: null,
      coverage: "unavailable",
      unavailable: "No saved Summary. Use scoped annotations or filtered transcript evidence.",
    };
  }

  if (result.freshness === "stale") {
    return staleSummaryResult(result.summary);
  }

  const availableSections = Object.keys(result.summary.analysis) as Array<keyof SummaryAnalysis>;

  const { items } = summaryItems(result.summary.analysis, sections);

  return selectedAssistantPage(
    items,
    input,
    maxBytes,
    {
      ...summaryMetadata(result),
      selectedSections: sections,
      omittedSections: availableSections.filter((section) => !sections.includes(section)),
    },
    (selected) => (selected.length ? [summarySource(result.summary)] : []),
  );
}

function transcriptSource(summary: SavedSummary, passage: EvidencePassage): AssistantSource {
  return {
    kind: "transcript",
    id: passage.segmentId,
    revision: summary.source.generation,
    noteId: summary.noteId,
    recordingId: summary.source.recordingId,
    runId: summary.source.runId,
    startSeconds: passage.startSeconds,
    endSeconds: passage.endSeconds,
    label: `${passage.providerTrackId} · ${Math.floor(passage.startSeconds)}s`,
  };
}

export function selectAssistantSummaryEvidence(
  result: SummaryResult,
  context: SummaryContext,
  input: Selection,
  maxBytes: number,
) {
  const { summary } = result;

  if (
    summary.noteId !== input.noteId ||
    summary.jobId !== input.summaryJobId ||
    context.snapshotId !== summary.snapshotId ||
    JSON.stringify(context.source) !== JSON.stringify(summary.source)
  ) {
    throw new WorkspaceError("conflict", "Selected evidence does not belong to this Summary.");
  }

  if (result.freshness === "stale") {
    return staleSummaryResult(summary);
  }

  const { quotes } = summaryItems(
    summary.analysis,
    Object.keys(summary.analysis) as Array<keyof SummaryAnalysis>,
  );

  const quotesById = new Map(quotes.map((quote) => [quote.quoteId, quote]));

  const passages = new Map(context.passages.map((passage) => [passage.evidenceId, passage]));

  const missingIds: string[] = [];

  const items: Array<SelectedItem & { passage: EvidencePassage }> = [];

  for (const id of [...new Set(input.quoteIds ?? [])]) {
    const quote = quotesById.get(id);

    const passage = quote ? passages.get(quote.evidenceId) : undefined;

    if (!quote || !passage) {
      missingIds.push(id);
      continue;
    }

    if (!passage.text.includes(quote.quote)) {
      throw new WorkspaceError("conflict", "Saved quote does not match its immutable evidence.");
    }

    items.push({
      id,
      passage,
      value: { quoteId: quote.quoteId, ...passageIdentity(passage), text: quote.quote },
    });
  }

  for (const id of [...new Set(input.evidenceIds ?? [])]) {
    const passage = passages.get(id);

    if (!passage) {
      missingIds.push(id);
      continue;
    }

    items.push({ id, passage, value: { ...passageIdentity(passage), text: passage.text } });
  }

  // Keep full passage text internal when only an exact quote was requested.
  const identities = new Map(items.map((item) => [item.id, item.passage]));

  return selectedAssistantPage(
    items.map(({ id, value }) => ({ id, value })),
    input,
    maxBytes,
    { ...summaryMetadata(result), missingIds, selectionScope: "requested-ids-only" },
    (selected) => [
      ...new Map(
        selected.map((item) => {
          const source = transcriptSource(summary, identities.get(item.id)!);

          return [source.id, source] as const;
        }),
      ).values(),
    ],
  );
}

function passageIdentity(passage: EvidencePassage) {
  return {
    evidenceId: passage.evidenceId,
    segmentId: passage.segmentId,
    segmentRevision: passage.segmentRevision,
    attributionRevision: passage.attributionRevision,
    sourceUtteranceId: passage.sourceUtteranceId,
    speakerLabel: passage.providerTrackId,
    assignment: passage.assignment,
    startSeconds: passage.startSeconds,
    endSeconds: passage.endSeconds,
  };
}

export function selectAssistantAnnotations(
  artifacts: AssistantArtifactListItem[],
  input: Pick<Selection, "offset" | "limit">,
  maxBytes: number,
) {
  return selectedAssistantPage(
    artifacts
      .filter((artifact) => artifact.kind === "annotation")
      .map((artifact) => ({
        id: artifact.id,
        value: {
          name: artifact.name,
          revision: artifact.revision,
          createdAt: artifact.createdAt,
          noteId: artifact.noteId,
        },
      })),
    input,
    maxBytes,
    {
      discoveryScope: "actor-note-latest-100-artifacts",
      candidateLimitReached: artifacts.length === 100,
      contentRead: false,
    },
    (selected) =>
      selected.map((item) => ({
        kind: "artifact",
        id: item.id,
        revision: item.value.revision,
        label: item.value.name,
      })),
  );
}

export async function readAssistantSelectedEvidence(
  env: Pick<Cloudflare.Env, "HYPERDRIVE" | "RECORDING_ARTIFACTS">,
  principal: Principal,
  workspaceId: string,
  input: Selection,
  maxBytes: number,
) {
  if (input.section === "annotations") {
    const artifacts = await withJobDatabase(env, (db) =>
      createAssistantRepository(db).listArtifacts(principal, workspaceId, input.noteId),
    );

    return selectAssistantAnnotations(artifacts, input, maxBytes);
  }

  const result = await withJobDatabase(env, async (db) => {
    const read = createAnalysisRepository(db).read;

    const jobId =
      input.summaryJobId ??
      (
        await read.overview({
          principal,
          workspaceId,
          noteId: input.noteId,
          canGenerate: false,
        })
      ).latestSummaryJobId;

    if (!jobId) {
      return null;
    }

    const saved = await read.result({ principal, workspaceId, jobId });

    if (saved.summary.noteId !== input.noteId) {
      throw new WorkspaceError("not_found", "Summary is unavailable for this note.");
    }

    return saved;
  });

  if (!result || result.freshness === "stale" || input.section === "summary") {
    return selectAssistantSummary(result, input, maxBytes);
  }

  const snapshot = await withJobDatabase(env, (db) =>
    createAnalysisRepository(db).read.evidence({
      principal,
      workspaceId,
      jobId: result.summary.jobId,
    }),
  );

  const context = await readSummarySnapshot(
    env.RECORDING_ARTIFACTS,
    workspaceId,
    result.summary.jobId,
    snapshot.reference,
    snapshot.maxContextBytes,
  );

  // The evidence reader authorizes this immutable snapshot. Returned generation
  // dependencies are checked again by the existing publication/write fences.
  return selectAssistantSummaryEvidence(result, context, input, maxBytes);
}
