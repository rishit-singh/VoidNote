// Workflow failures cross serialization boundaries. These fixed categories and
// messages are public; detailed projector/provider errors are not.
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
  readonly reason: keyof typeof summaryRejections;

  constructor(reason: keyof typeof summaryRejections = "historical") {
    super(summaryRejections[reason]);
    this.name = "SummaryOutputValidationError";
    this.reason = reason;
  }
}
