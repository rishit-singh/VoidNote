import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
  OBSERVATION_DEFERRED,
  workflowParamsSchema,
  type ProcessingParams,
} from "./src/contracts/recording-processing";
import { withRecordingDatabase } from "./src/server/recording-database";
import {
  ProviderRequestError,
  pyannote,
  boundedJSON,
  normalizePyannote,
} from "./src/server/pyannote";
import { signedRecordingURL } from "./src/server/recording-capability";
import { WorkspaceError } from "./src/contracts/workspace";
import { reportDiagnostic } from "./src/telemetry/diagnostics";
import { processingConfigSchema } from "./src/server/recording-bindings";
import { z } from "zod";

const processingPauseSchema = workflowParamsSchema.extend({
  status: z.enum(["configuration_unavailable", "claim_interrupted", "observation_deferred"]),
});

export async function dispatchRecordingOutbox(env: CloudflareEnv) {
  const canSubmit = processingConfigSchema.safeParse(env).success;
  const pending = await withRecordingDatabase(env.HYPERDRIVE.connectionString, (repo) =>
    repo.pendingDispatch(canSubmit),
  );
  if (!pending.length) return;
  if (!env.PYANNOTE_API_KEY?.trim()) {
    reportDiagnostic({
      operation: "recording.dispatch",
      outcome: "deferred",
      details: { reason: "processing_not_configured" },
    });
    return;
  }
  const result = await env.PROCESS_RECORDING.createBatch({
    instances: pending.map(({ workspaceId, runId }) => ({
      id: runId,
      params: { workspaceId, runId },
    })),
  });
  const accepted = new Set(result.created.map((instance) => instance.id));
  for (const error of result.errors) {
    const params = pending.find((item) => item.runId === error.id);
    if (error.code === 10405 && error.id && params) {
      // Dispatch acknowledgement can survive a Workflow that exited before claim.
      if (params.status === "queued" || params.status === "running") {
        try {
          const instance = await env.PROCESS_RECORDING.get(error.id);
          const state = await instance.status();
          if (state.status === "complete") {
            const pause = processingPauseSchema.safeParse(state.output);
            // Workflow IDs are global to the binding; DB run IDs are workspace-scoped.
            if (
              pause.success &&
              pause.data.workspaceId === params.workspaceId &&
              pause.data.runId === params.runId
            )
              await instance.restart();
          }
        } catch (cause) {
          reportDiagnostic({
            operation: "recording.dispatch",
            outcome: "retry",
            error: cause,
            scope: { workspaceId: params.workspaceId, runId: params.runId },
            details: { stage: "recover_workflow" },
          });
          continue;
        }
      }
      accepted.add(error.id);
      continue;
    }
    reportDiagnostic({
      operation: "recording.dispatch",
      outcome: "retry",
      error,
      ...(params ? { scope: { workspaceId: params.workspaceId, runId: params.runId } } : {}),
      details: { stage: "create_workflow", reason: "batch_item_rejected" },
    });
  }
  for (const item of pending)
    if (accepted.has(item.runId))
      await withRecordingDatabase(env.HYPERDRIVE.connectionString, (repo) =>
        repo.dispatched(item.workspaceId, item.runId),
      );
}

export class RecordingProcessingWorkflow extends WorkflowEntrypoint<
  CloudflareEnv,
  ProcessingParams
> {
  async run(event: WorkflowEvent<ProcessingParams>, step: WorkflowStep) {
    const { workspaceId, runId } = workflowParamsSchema.parse(event.payload);
    const database = <T>(work: Parameters<typeof withRecordingDatabase<T>>[1]) =>
      withRecordingDatabase(this.env.HYPERDRIVE.connectionString, work);
    try {
      const submission = await step.do(
        "submit once",
        { retries: { limit: 0, delay: "1 second" }, timeout: "2 minutes" },
        async () => {
          // Configuration may change after dispatch. Leave the paid marker untouched;
          // the scheduled dispatcher can recover this same queued run after setup.
          const config = processingConfigSchema.safeParse(this.env);
          const state = config.success
            ? await database((repo) => repo.claimSubmission(workspaceId, runId))
            : { ...(await database((repo) => repo.execution(workspaceId, runId))), submit: false };
          if (!config.success && !state.run.providerJobId && state.run.status === "queued") {
            reportDiagnostic({
              operation: "recording.workflow",
              outcome: "deferred",
              scope: { workspaceId, runId },
              details: { stage: "submit", reason: "processing_not_configured" },
            });
            return "configuration_unavailable";
          }
          // This database marker survives an isolate/step crash before we know the
          // job ID. A repeated execution never repeats the paid POST.
          if (state.run.status === "succeeded") return "succeeded";
          if (!state.submit) {
            if (state.run.providerJobId) return "submitted";
            if (state.run.status === "failed" || state.run.status === "blocked") return "failed";
            await database((repo) =>
              repo.status(
                workspaceId,
                runId,
                "submission_unknown",
                "Awaiting a provider callback. The paid request will not be repeated.",
              ),
            );
            return "submission_unknown";
          }
          const path = `/api/recording-media/${workspaceId}/${state.recording.noteId}/${state.recording.id}`;
          const audioUrl = signedRecordingURL(
            this.env.APP_URL,
            path,
            this.env.RECORDING_CAPABILITY_SECRET,
            60 * 60,
          );
          const callback = signedRecordingURL(
            this.env.APP_URL,
            `/api/processing-callback/${workspaceId}/${runId}`,
            this.env.RECORDING_CAPABILITY_SECRET,
            24 * 60 * 60,
          );
          try {
            const result = await pyannote(this.env.PYANNOTE_API_KEY.trim()).submit(
              audioUrl,
              callback,
            );
            await database((repo) => repo.bindJob(workspaceId, runId, result.jobId));
            return "submitted";
          } catch (error) {
            const status =
              error instanceof ProviderRequestError && !error.ambiguous
                ? "failed"
                : "submission_unknown";
            reportDiagnostic({
              operation: "recording.provider.submit",
              outcome: status === "failed" ? "failed" : "deferred",
              error,
              scope: { workspaceId, runId },
              details: {
                provider: "pyannote",
                stage: "submit",
                reason: status,
                ...(error instanceof ProviderRequestError && error.status
                  ? { httpStatus: error.status }
                  : {}),
              },
            });
            await database((repo) =>
              repo.status(
                workspaceId,
                runId,
                status,
                status === "failed"
                  ? "Provider rejected the request. Source audio is retained."
                  : "Submission outcome is unknown. Awaiting the provider callback; no automatic resubmission.",
              ),
            );
            return status;
          }
        },
      );
      if (submission === "configuration_unavailable")
        return { workspaceId, runId, status: submission };
      if (submission === "failed" || submission === "succeeded") return { status: submission };
      for (let attempt = 0; attempt < 360; attempt++) {
        const result = await step.do(
          `observe ${attempt}`,
          {
            retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
            timeout: "2 minutes",
          },
          async () => {
            const state = await database((repo) => repo.execution(workspaceId, runId));
            if (state.run.status === "succeeded") return "succeeded";
            if (!state.run.providerJobId) return "submission_unknown";
            const providerKey = this.env.PYANNOTE_API_KEY?.trim();
            if (!providerKey) {
              await database((repo) =>
                repo.status(workspaceId, runId, "running", OBSERVATION_DEFERRED),
              );
              return "observation_deferred";
            }
            const provider = pyannote(providerKey);
            const result = await provider.getState(state.run.providerJobId);
            if (result.status === "failed" || result.status === "canceled") {
              reportDiagnostic({
                operation: "recording.provider.observe",
                outcome: result.status === "canceled" ? "skipped" : "failed",
                scope: { workspaceId, runId },
                details: { provider: "pyannote", stage: "observe", reason: result.status },
              });
              await database((repo) =>
                repo.status(
                  workspaceId,
                  runId,
                  "failed",
                  "Provider job failed or was canceled. Source audio is retained.",
                ),
              );
              return "failed";
            }
            if (result.status !== "succeeded") {
              await database((repo) => repo.status(workspaceId, runId, "running"));
              return "running";
            }
            const rawKey = `${workspaceId}/processing/${runId}/provider-result.json`;
            await this.env.RECORDING_ARTIFACTS.put(rawKey, result.raw, {
              httpMetadata: { contentType: "application/json" },
            });
            // Only an R2 reference leaves the step, not the potentially large result.
            return rawKey;
          },
        );
        if (result === "observation_deferred") return { workspaceId, runId, status: result };
        if (result === "failed" || result === "succeeded") return { status: result };
        if (result !== "running" && result !== "submission_unknown") {
          await step.do("publish transcript", async () => {
            const state = await database((repo) => repo.execution(workspaceId, runId));
            if (!state.run.providerJobId) throw new Error("Provider job identity is missing.");
            const object = await this.env.RECORDING_ARTIFACTS.get(result);
            if (!object) throw new Error("Stored provider output is unavailable.");
            const raw = await boundedJSON(new Response(object.body));
            const turns = normalizePyannote(raw.data, state.run.providerJobId);
            await database((repo) => repo.publish(workspaceId, runId, result, turns));
          });
          return { status: "succeeded" };
        }
        await step.sleep(`wait ${attempt}`, "30 seconds");
      }
      await step.do("record polling deadline", async () => {
        reportDiagnostic({
          operation: "recording.provider.observe",
          outcome: "deferred",
          scope: { workspaceId, runId },
          details: { stage: "observe", reason: "polling_deadline" },
        });
        const state = await database((repo) => repo.execution(workspaceId, runId));
        await database((repo) =>
          repo.status(
            workspaceId,
            runId,
            state.run.providerJobId ? "failed" : "submission_unknown",
            "Processing observation reached its deadline. Retry status to resume; audio remains saved.",
          ),
        );
      });
      return { status: "deadline" };
    } catch (error) {
      reportDiagnostic({
        operation: "recording.workflow",
        outcome: "failed",
        error,
        scope: { workspaceId, runId },
        details: { stage: "execute" },
      });
      const failure = await step.do("record failure", async () => {
        if (
          error instanceof WorkspaceError &&
          (error.code === "forbidden" || error.code === "not_found")
        ) {
          await database((repo) =>
            repo.status(
              workspaceId,
              runId,
              "blocked",
              "The recording, note, or submitting account is no longer authorized.",
            ),
          );
          return "blocked";
        }
        const state = await database((repo) => repo.execution(workspaceId, runId));
        const status = state.run.providerJobId
          ? "failed"
          : state.run.status === "queued"
            ? "queued"
            : "submission_unknown";
        await database((repo) =>
          repo.status(
            workspaceId,
            runId,
            status,
            "Processing was interrupted. Retry status safely; the paid submission is never repeated.",
          ),
        );
        return status;
      });
      if (failure === "queued") return { workspaceId, runId, status: "claim_interrupted" };
      throw new Error("Recording processing could not complete.", { cause: error });
    }
  }
}
