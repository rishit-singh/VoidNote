import { createHash } from "node:crypto";

import type { Principal } from "../../contracts/workspace";
import { loadSummaryResearchSource } from "../../db/analysis/repository";
import { createUsageRepository } from "../../db/usage";
import type { ContextReference } from "../context";
import { contextReferenceSchema, readSummarySnapshot, validateSummaryContext } from "../context";
import { withAnalysisDatabase, withJobDatabase, withSummaryInferenceDatabase } from "../jobs";
import type { SummaryPolicy, SummaryUsage } from "../runtime";
import { summaryPolicySchema } from "../runtime";
import type { SummaryEnvironment } from "./agent";
import { renderSummaryPrompt } from "./instructions";
import { interpretSummaryPublication } from "./output";
import { SummaryCapacityError } from "./preparation";

export async function getSummaryExecution(
  env: SummaryEnvironment,
  workspaceId: string,
  jobId: string,
) {
  const job = await withAnalysisDatabase(env, (repo) => repo.execution(workspaceId, jobId));
  summaryPolicySchema.parse(job.policy);

  return job;
}

export async function reserveSummaryInference(
  env: SummaryEnvironment,
  workspaceId: string,
  jobId: string,
  policy: SummaryPolicy,
  inputTokenBound: number,
): Promise<void> {
  await withSummaryInferenceDatabase(env, (repo) =>
    repo.claimInference({
      workspaceId,
      jobId,
      model: policy.model,
      inputTokenBound,
      maxOutputTokens: policy.maxOutputTokens,
    }),
  );
}

export async function settleSummaryInference(
  env: SummaryEnvironment,
  workspaceId: string,
  jobId: string,
  usage: SummaryUsage,
): Promise<void> {
  await withJobDatabase(env, (db) =>
    createUsageRepository(db).recordInference({ workspaceId, requestId: jobId, ...usage }),
  );
}

export async function prepareSummaryContext(
  env: SummaryEnvironment,
  workspaceId: string,
  jobId: string,
): Promise<ContextReference> {
  const job = await getSummaryExecution(env, workspaceId, jobId);

  if (job.context) {
    return contextReferenceSchema.parse(job.context);
  }

  const context = validateSummaryContext(
    await withAnalysisDatabase(env, (repo) => repo.prepareContext(workspaceId, jobId)),
  );
  const body = JSON.stringify(context);

  const bytes = new TextEncoder().encode(body).byteLength;
  if (bytes > job.policy.maxContextBytes) {
    throw new SummaryCapacityError("snapshot bytes", bytes, job.policy.maxContextBytes);
  }

  const checksum = createHash("sha256").update(body).digest("hex");
  const reference = contextReferenceSchema.parse({
    snapshotId: context.snapshotId,
    objectKey: `analysis/${workspaceId}/${jobId}/context-${checksum}.json`,
    checksum,
    source: context.source,
    noteRevision: context.noteRevision,
    profiles: context.people.map((person) => ({
      personId: person.personId,
      revision: person.revision,
    })),
  });

  // Content-addressed writes are safe to repeat. Only the pinned reference is
  // visible to a job; interrupted pre-pin writes are private orphan candidates.
  await env.RECORDING_ARTIFACTS.put(reference.objectKey, body, {
    httpMetadata: { contentType: "application/json" },
  });

  return withAnalysisDatabase(env, (repo) => repo.pinContext(workspaceId, jobId, reference));
}

async function loadContext(
  env: SummaryEnvironment,
  workspaceId: string,
  jobId: string,
  input: ContextReference,
) {
  const job = await getSummaryExecution(env, workspaceId, jobId);
  const reference = contextReferenceSchema.parse(input);
  const pinned = contextReferenceSchema.parse(job.context);

  if (JSON.stringify(reference) !== JSON.stringify(pinned)) {
    throw new Error("Context reference does not match the accepted job.");
  }

  const context = await readSummarySnapshot(
    env.RECORDING_ARTIFACTS,
    workspaceId,
    jobId,
    reference,
    job.policy.maxContextBytes,
  );

  return { context, job };
}

export async function loadSummaryPrompt(
  env: SummaryEnvironment,
  workspaceId: string,
  jobId: string,
  reference: ContextReference,
): Promise<string> {
  const { context, job } = await loadContext(env, workspaceId, jobId, reference);
  const prompt = renderSummaryPrompt(job.policy.promptVersion, context).user;
  // Workflows limits a non-streamed step result to 1 MiB. Leave room for
  // serialization framing; the final request still has a separate model fence.
  const checkpointLimitBytes = 1_048_576 - 2048;
  const jsonBytes = new TextEncoder().encode(JSON.stringify(prompt)).byteLength;
  // A structured-clone serializer may store the entire string as UTF-16
  // when even one character cannot be represented with a single byte.
  const bytes = /[\u0100-\u{10ffff}]/u.test(prompt)
    ? Math.max(jsonBytes, prompt.length * 2)
    : jsonBytes;
  if (bytes > checkpointLimitBytes) {
    throw new SummaryCapacityError("prompt checkpoint bytes", bytes, checkpointLimitBytes);
  }

  return prompt;
}

export async function publishSummary(
  env: SummaryEnvironment,
  workspaceId: string,
  jobId: string,
  reference: ContextReference,
  input: unknown,
) {
  const { context, job } = await loadContext(env, workspaceId, jobId, reference);
  const { analysis, researchTargets } = interpretSummaryPublication(
    job.policy.promptVersion,
    input,
    context,
    job.policy.maxOutputBytes,
  );

  return withAnalysisDatabase(env, (repo) =>
    repo.publish(workspaceId, jobId, reference, analysis, researchTargets),
  );
}

/** Authorized exact saved summary + original immutable passage identities/quotes. */
export async function loadSummaryResearchContext(
  env: Pick<SummaryEnvironment, "HYPERDRIVE" | "RECORDING_ARTIFACTS">,
  principal: Principal,
  workspaceId: string,
  summaryId: string,
) {
  const source = await withJobDatabase(env, (db) =>
    db.transaction((tx) => loadSummaryResearchSource(tx, principal, workspaceId, summaryId)),
  );
  const context = await readSummarySnapshot(
    env.RECORDING_ARTIFACTS,
    workspaceId,
    source.summary.jobId,
    source.reference,
    source.maxContextBytes,
  );

  return { ...source, context };
}

export async function failSummary(
  env: SummaryEnvironment,
  workspaceId: string,
  jobId: string,
  status: "failed" | "blocked" | "superseded",
  message: string,
) {
  await withAnalysisDatabase(env, (repo) => repo.fail(workspaceId, jobId, status, message));
}
