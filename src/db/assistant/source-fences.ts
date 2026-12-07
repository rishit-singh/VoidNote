import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { summaryResearchTargetsSchema } from "../../contracts/analysis/research-targets";
import type { AssistantSource } from "../../contracts/assistant";
import { researchSummaryOriginSchema } from "../../contracts/research/runs";
import { type Principal, WorkspaceError } from "../../contracts/workspace";
import { enrichOperation } from "../../telemetry/operations";
import analysis from "../analysis";
import {
  assistantArtifacts,
  assistantMemories,
  assistantMessages,
  assistantThreads,
} from "../assistant-schema";
import { researchRuns } from "../research-runs-schema";
import { analysisJobs, notes, noteSummaries, people, processingRuns, recordings } from "../schema";
import {
  fingerprint,
  MAX_SOURCE_DEPENDENCIES,
  MAX_SOURCE_DEPTH,
  type SourceValidationBudget,
  type Transaction,
} from "./shared";
import { readTranscriptSources } from "./transcript-sources";

/** Retry only the SQL publication with its original output/fingerprint. */
export class SourceClosureChanged extends Error {
  override name = "SourceClosureChanged";
}

type Input = {
  tx: Transaction;
  principal: Principal;
  workspaceId: string;
  sources: AssistantSource[];
  budget: SourceValidationBudget;
};

async function discover({ tx, principal, workspaceId, sources, budget }: Input) {
  const graph = {
    memories: new Set<string>(),
    notes: new Set<string>(),
    runs: new Set<string>(),
    recordings: new Set<string>(),
    jobs: new Set<string>(),
    summaries: new Set<string>(),
    people: new Set<string>(),
    research: new Set<string>(),
  };

  const identities = new Map<string, string>();

  const visited = new Set<string>();

  const dependencies = new Map<string, AssistantSource>();

  const visiting = new Set<string>();

  async function walk(source: AssistantSource, depth: number, allowSupersession: boolean) {
    if (depth > MAX_SOURCE_DEPTH) {
      throw new WorkspaceError("conflict", "Source dependency depth exceeds the validation bound");
    }

    const key = fingerprint({ ...source, label: undefined, allowSupersession });

    if (visiting.has(key)) {
      throw new WorkspaceError("conflict", "Source dependencies contain a cycle");
    }

    if (visited.has(key)) {
      return;
    }

    if (visited.size + visiting.size >= MAX_SOURCE_DEPENDENCIES) {
      throw new WorkspaceError("conflict", "Too many source dependencies to validate");
    }

    visiting.add(key);
    dependencies.set(key, source);
    let children: AssistantSource[] = [];

    let childrenAllowSupersession = false;

    switch (source.kind) {
      case "note":
        graph.notes.add(source.id);
        break;
      case "person":
        graph.people.add(source.id);
        break;
      case "transcript":
        if (source.noteId) {
          graph.notes.add(source.noteId);
        }

        if (source.runId) {
          graph.runs.add(source.runId);
        }

        if (source.recordingId) {
          graph.recordings.add(source.recordingId);
        }

        break;
      case "summary": {
        if (!source.noteId || source.noteId === source.id) {
          throw new WorkspaceError("conflict", "Summary sources require their note scope.");
        }

        const summary = await analysis.sources.discover({
          tx,
          workspaceId,
          jobId: source.id,
          noteId: source.noteId,
        });

        graph.notes.add(source.noteId);
        graph.runs.add(summary.context.source.runId);
        graph.recordings.add(summary.context.source.recordingId);
        graph.jobs.add(source.id);
        graph.summaries.add(summary.summaryId);

        for (const profile of summary.context.profiles) {
          graph.people.add(profile.personId);
        }

        identities.set(key, fingerprint(summary));
        break;
      }

      case "memory": {
        const [memory] = await tx
          .select({
            sources: assistantMemories.sources,
            subjectId: assistantMemories.subjectId,
            revision: assistantMemories.revision,
            status: assistantMemories.status,
          })
          .from(assistantMemories)
          .where(
            and(
              eq(assistantMemories.workspaceId, workspaceId),
              eq(assistantMemories.actorId, principal.id),
              eq(assistantMemories.id, source.id),
            ),
          )
          .limit(1);

        if (!memory) {
          throw new WorkspaceError("not_found", "Memory not found");
        }

        graph.memories.add(source.id);

        if (memory.subjectId) {
          graph.people.add(memory.subjectId);
        }

        identities.set(key, fingerprint(memory));

        const supersession =
          allowSupersession && source.revision !== undefined
            ? budget.memorySupersessions?.get(source.id)
            : undefined;

        children = supersession?.revisions.has(source.revision!)
          ? supersession.replacement
          : memory.sources;
        break;
      }

      case "message": {
        const [message] = await tx
          .select({
            sources: assistantMessages.sources,
            tools: assistantMessages.tools,
            noteId: assistantThreads.noteId,
          })
          .from(assistantMessages)
          .innerJoin(
            assistantThreads,
            and(
              eq(assistantThreads.workspaceId, workspaceId),
              eq(assistantThreads.id, assistantMessages.threadId),
              eq(assistantThreads.actorId, principal.id),
            ),
          )
          .where(
            and(
              eq(assistantMessages.workspaceId, workspaceId),
              eq(assistantMessages.id, source.id),
            ),
          )
          .limit(1);

        if (!message) {
          throw new WorkspaceError("not_found", "Source message not found");
        }

        if (message.noteId) {
          graph.notes.add(message.noteId);
        }

        identities.set(key, fingerprint(message));
        children = [...message.sources, ...message.tools.flatMap((tool) => tool.sources)];
        childrenAllowSupersession = allowSupersession;
        break;
      }

      case "artifact": {
        const [artifact] = await tx
          .select({
            sources: assistantArtifacts.sources,
            noteId: assistantArtifacts.noteId,
            revision: assistantArtifacts.revision,
          })
          .from(assistantArtifacts)
          .where(
            and(
              eq(assistantArtifacts.workspaceId, workspaceId),
              eq(assistantArtifacts.actorId, principal.id),
              eq(assistantArtifacts.id, source.id),
            ),
          )
          .limit(1);

        if (!artifact) {
          throw new WorkspaceError("not_found", "Artifact not found");
        }

        if (artifact.noteId) {
          graph.notes.add(artifact.noteId);
        }

        identities.set(key, fingerprint(artifact));
        children = artifact.sources;
        break;
      }

      case "research-finding":
      case "research-report": {
        if (!source.researchRunId) {
          throw new WorkspaceError("conflict", "Research sources require an exact publication");
        }

        const [run] = await tx
          .select({
            noteId: researchRuns.noteId,
            personId: researchRuns.personId,
            payload: researchRuns.payload,
          })
          .from(researchRuns)
          .where(
            and(
              eq(researchRuns.workspaceId, workspaceId),
              eq(researchRuns.actorId, principal.id),
              eq(researchRuns.id, source.researchRunId),
            ),
          )
          .limit(1);

        if (!run) {
          throw new WorkspaceError("not_found", "Research run not found");
        }

        graph.research.add(source.researchRunId);

        if (run.noteId) {
          graph.notes.add(run.noteId);
        }

        if (run.personId) {
          graph.people.add(run.personId);
        }

        // Historical research checks the saved manifest, not today's Summary
        // transcript generation. Its manifest subjects still need lifecycle fences.
        const origin = z
          .object({ summaryOrigin: researchSummaryOriginSchema.optional() })
          .parse(run.payload).summaryOrigin;

        if (origin) {
          const [summary] = await tx
            .select({
              targets: noteSummaries.researchTargets,
            })
            .from(noteSummaries)
            .where(
              and(
                eq(noteSummaries.workspaceId, workspaceId),
                eq(noteSummaries.id, origin.summaryId),
              ),
            )
            .limit(1);

          graph.summaries.add(origin.summaryId);
          identities.set(`${key}:manifest`, fingerprint(summary));
          const targets = summaryResearchTargetsSchema.safeParse(summary?.targets);

          for (const person of targets.success ? targets.data.people : []) {
            if (person.personId) {
              graph.people.add(person.personId);
            }
          }
        }

        identities.set(key, fingerprint(run));
        break;
      }

      case "url":
        break;
    }

    for (const dependency of children) {
      await walk(dependency, depth + 1, childrenAllowSupersession);
    }

    visiting.delete(key);
    visited.add(key);
  }

  for (const source of sources) {
    await walk(source, 0, true);
  }

  return { graph, identities, sources: [...dependencies.values()] };
}

/** Discover the entire bounded graph before taking any source lock. The mutable
 * memory graph is fenced first; all Summary dependencies follow execution order.
 * Semantic validation still runs after these fences, using current rows.
 */
export async function fencePublicationSources(input: Input) {
  const { tx, workspaceId } = input;

  const discovered = await discover(input);

  const { graph } = discovered;

  if (graph.memories.size) {
    // Memory revisions can already own a target UPDATE lock before validating
    // their dependencies. Never wait on that target while holding other memory
    // rows; release this publication transaction and retry its original output.
    try {
      await tx
        .select({ id: assistantMemories.id })
        .from(assistantMemories)
        .where(
          and(
            eq(assistantMemories.workspaceId, workspaceId),
            inArray(assistantMemories.id, [...graph.memories].sort()),
          ),
        )
        .orderBy(assistantMemories.id)
        .for("share", { noWait: true });
    } catch (error) {
      const cause = error instanceof Error && "cause" in error ? error.cause : error;

      if (cause && typeof cause === "object" && "code" in cause && cause.code === "55P03") {
        throw new SourceClosureChanged("Source memory is being revised", { cause: error });
      }

      throw error;
    }
  }

  // Each table is a lock class; one sorted statement per nonempty class avoids
  // input-order and recursive-branch inversions without a workspace-wide mutex.
  for (const [table, ids] of [
    [notes, graph.notes],
    [processingRuns, graph.runs],
    [recordings, graph.recordings],
    [analysisJobs, graph.jobs],
    [noteSummaries, graph.summaries],
    [people, graph.people],
    [researchRuns, graph.research],
  ] as const) {
    if (ids.size) {
      await tx
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.workspaceId, workspaceId), inArray(table.id, [...ids].sort())))
        .orderBy(table.id)
        .for("share");
    }
  }

  const current = await discover(input);

  const identity = (value: Awaited<ReturnType<typeof discover>>) =>
    fingerprint({
      graph: Object.fromEntries(
        Object.entries(value.graph).map(([kind, ids]) => [kind, [...ids].sort()]),
      ),
      identities: [...value.identities].sort(([a], [b]) => a.localeCompare(b)),
    });

  if (identity(current) !== identity(discovered)) {
    // Do not acquire earlier-class locks introduced while discovery was unlocked.
    throw new SourceClosureChanged("Source dependencies changed during publication");
  }

  const transcripts = await readTranscriptSources(tx, workspaceId, current.sources);

  if (transcripts) {
    input.budget.transcripts = transcripts;
  }

  enrichOperation({
    "assistant.sources.distinct": current.sources.length,
    "assistant.sources.transcripts": current.sources.filter(
      (source) => source.kind === "transcript",
    ).length,
    "assistant.sources.lock_classes": Object.values(graph).filter((ids) => ids.size > 0).length,
  });
}
