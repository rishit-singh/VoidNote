// Workflow step failures cross a serialization boundary. Only these fixed
// application messages may be returned to a user, never a Zod or provider error.
export const summaryRejections = {
  historical: "Summary output did not meet its pinned evidence and compression requirements.",
  shape: "The generated Summary core did not match its required structure.",
  claims: "The generated Summary core had invalid or repeated claims or claim references.",
  citation: "A Summary core claim did not cite an exact quotation from its pinned source passage.",
  action: "A Summary action candidate had invalid commitment, owner, or date evidence.",
  compression: "The generated Summary exceeded its pinned prose word limit.",
  inputBytes: "The complete model answer exceeded the pinned output byte limit.",
  analysisBytes: "The projected Summary exceeded the pinned output byte limit.",
} as const;

export class SummaryOutputValidationError extends Error {
  constructor(reason: keyof typeof summaryRejections = "historical") {
    super(summaryRejections[reason]);
    this.name = "SummaryOutputValidationError";
  }
}

/** Detailed projector errors are for local validation; only reason is public. */
export class SummaryDraftValidationError extends Error {
  readonly reason: "claims" | "citation" | "action" | "compression";

  constructor(reason: SummaryDraftValidationError["reason"], detail: string) {
    super(detail);
    this.reason = reason;
  }
}
