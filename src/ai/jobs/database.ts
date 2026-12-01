import { createAnalysisRepository } from "../../db/analysis";
import { withDatabaseConnection } from "../../db/connection";
import type { Database } from "../../db/repository";
import { createSummaryBudgetRepository } from "../../db/summary-budget";

type DatabaseEnvironment = { HYPERDRIVE: { connectionString: string } };

// A request or durable step owns this client. It never crosses a Workflow wait.
export async function withJobDatabase<T>(
  env: DatabaseEnvironment,
  work: (db: Database) => Promise<T>,
): Promise<T> {
  return withDatabaseConnection(env.HYPERDRIVE.connectionString, work);
}

export function withAnalysisDatabase<T>(
  env: DatabaseEnvironment,
  work: (repository: ReturnType<typeof createAnalysisRepository>) => Promise<T>,
): Promise<T> {
  return withJobDatabase(env, (db) => work(createAnalysisRepository(db)));
}

export function withSummaryInferenceDatabase<T>(
  env: DatabaseEnvironment,
  work: (repository: ReturnType<typeof createSummaryBudgetRepository>) => Promise<T>,
): Promise<T> {
  return withJobDatabase(env, (db) => work(createSummaryBudgetRepository(db)));
}
