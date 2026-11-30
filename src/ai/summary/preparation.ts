import { WorkspaceError } from "../../contracts/workspace";

export class SummaryCapacityError extends WorkspaceError {
  readonly measured: number;
  readonly limit: number;

  constructor(resource: string, measured: number, limit: number) {
    super("conflict", `Summary ${resource} exceeds capacity (${measured}; limit ${limit}).`);
    this.measured = measured;
    this.limit = limit;
  }
}

export class StaleSummarySourceError extends WorkspaceError {
  constructor() {
    super("conflict", "The pinned Summary source changed before inference.");
  }
}

/** Successful step values keep their historical checkpoint shape. */
export async function capturePreparation<T>(prepare: () => Promise<T>) {
  try {
    return await prepare();
  } catch (error) {
    if (!(error instanceof WorkspaceError)) {
      throw error;
    }

    let reason: "capacity" | "stale" | "unavailable";
    if (error instanceof SummaryCapacityError) {
      reason = "capacity";
    } else if (error.code === "conflict") {
      reason = "stale";
    } else if (error.code === "forbidden" || error.code === "not_found") {
      reason = "unavailable";
    } else {
      throw error;
    }

    return {
      terminal: true as const,
      reason,
      status: reason === "stale" ? ("superseded" as const) : ("blocked" as const),
      message: error.message,
      ...(error instanceof SummaryCapacityError
        ? { measured: error.measured, limit: error.limit }
        : {}),
    };
  }
}

export type PreparationRejection = Awaited<ReturnType<typeof capturePreparation<never>>>;

/** Created locally from a serialized step value, never transported as an exception. */
export class PreparationRejected extends Error {
  readonly result: PreparationRejection;

  constructor(result: PreparationRejection) {
    super(result.message);
    this.result = result;
  }
}
