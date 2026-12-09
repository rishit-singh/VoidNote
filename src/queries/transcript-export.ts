"use client";

import type { CorrectedTurn } from "@/contracts/transcript-corrections";
import { getQueryRuntime } from "@/lib/query-runtime";

import type { TranscriptScope } from "./transcript-corrections";

/** A complete export is a fresh, on-demand read, never an optimistic editor projection. */
export async function loadTranscriptExport(scope: TranscriptScope, signal: AbortSignal) {
  const runtime = getQueryRuntime();
  const turns: CorrectedTurn[] = [];
  const seen = new Set<string>();
  let generation: number | undefined;
  let cursor: string | null = null;

  do {
    signal.throwIfAborted();

    if (runtime !== getQueryRuntime() || runtime.identity?.workspaceId !== scope.workspaceId) {
      throw new DOMException("The workspace changed.", "AbortError");
    }

    const options = runtime.trpc.transcripts.page.queryOptions(
      { ...scope, ...(cursor ? { cursor } : {}) },
      { staleTime: 0, gcTime: 0, retry: false, trpc: { abortOnUnmount: true } },
    );
    const cancel = () => {
      void runtime.queryClient.cancelQueries({ queryKey: options.queryKey, exact: true });
    };

    signal.addEventListener("abort", cancel, { once: true });

    let page: Awaited<ReturnType<typeof runtime.client.transcripts.page.query>>;
    try {
      page = await runtime.queryClient.fetchQuery(options);
    } finally {
      signal.removeEventListener("abort", cancel);
    }

    signal.throwIfAborted();

    if (page.generation === undefined) {
      throw new Error("Refresh this page before downloading the transcript.");
    }

    if (generation !== undefined && generation !== page.generation) {
      throw new Error("The transcript changed during download. Try again.");
    }

    generation = page.generation;
    turns.push(...page.items);
    cursor = page.nextCursor;

    if (cursor !== null) {
      if (seen.has(cursor) || page.items.length === 0) {
        throw new Error("Could not load the full transcript. Please retry.");
      }

      seen.add(cursor);
    }
  } while (cursor !== null);

  if (!turns.some((turn) => turn.text.trim())) {
    throw new Error("This transcript has no speech to download.");
  }

  return turns;
}
