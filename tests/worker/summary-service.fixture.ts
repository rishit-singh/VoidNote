import type * as SummaryService from "../../src/ai/summary/service";
import { validateSummaryContext } from "../../src/ai/context";
import { interpretSummaryPublication } from "../../src/ai/summary/output";
import { StaleSummarySourceError, SummaryCapacityError } from "../../src/ai/summary/preparation";
import { WorkspaceError } from "../../src/contracts/workspace";

// Only the persistence/context boundary is replaced. Requests are intercepted
// in-process by Miniflare; no database, R2, or external service is contacted.
async function call<T>(operation: string, args: unknown[]): Promise<T> {
  const response = await fetch(`https://summary-service.test/${operation}`, {
    method: "POST",
    body: JSON.stringify(args),
  });
  if (!response.ok) {
    const claimRejection = response.headers.get("x-fixture-claim-rejection");
    if (claimRejection === "stale") throw new StaleSummarySourceError();
    if (claimRejection === "capacity")
      throw new SummaryCapacityError("model input token bound", 1042000, 1040384);
    const rejection = response.headers.get("x-fixture-prepare-rejection");
    if (rejection === "stale")
      throw new WorkspaceError("conflict", "Transcript changed before context preparation.");
    if (rejection === "unavailable")
      throw new WorkspaceError("forbidden", "Submitting account is no longer authorized.");
    if (rejection === "capacity") throw new SummaryCapacityError("snapshot bytes", 82540, 64000);
    if (response.headers.get("x-fixture-terminal-outage") === "true") {
      // Reach the real Workflow's terminal failure path without its production
      // multi-minute retry policy. Only the service failure is simulated.
      throw new NonRetryableError("Fixture terminal persistence outage");
    }
    throw new Error(`Fixture service rejected ${operation}`);
  }
  return response.json<T>();
}

export const getSummaryExecution: typeof SummaryService.getSummaryExecution = (_env, ...args) =>
  call("execution", args);

export const reserveSummaryInference: typeof SummaryService.reserveSummaryInference = (
  _env,
  ...args
) => call("reserve", args);

export const settleSummaryInference: typeof SummaryService.settleSummaryInference = (
  _env,
  ...args
) => call("settle", args);

export const prepareSummaryContext: typeof SummaryService.prepareSummaryContext = (_env, ...args) =>
  call("prepare", args);

export const loadSummaryPrompt: typeof SummaryService.loadSummaryPrompt = (_env, ...args) =>
  call("prompt", args);

export const publishSummary: typeof SummaryService.publishSummary = async (_env, ...args) => {
  const [workspaceId, jobId, reference, input] = args;
  const job = await getSummaryExecution(_env, workspaceId, jobId);
  const context = validateSummaryContext(await call("context", [workspaceId, jobId]));
  // Retain the production output validator/projection; only persistence and
  // snapshot retrieval are substituted in this Worker fixture.
  const { analysis, researchTargets } = interpretSummaryPublication(
    job.policy.promptVersion,
    input,
    context,
    job.policy.maxOutputBytes,
  );
  return call("publish", [workspaceId, jobId, reference, analysis, researchTargets]);
};

export const failSummary: typeof SummaryService.failSummary = (_env, ...args) => call("fail", args);
import { NonRetryableError } from "cloudflare:workflows";
