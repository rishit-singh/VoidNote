export { SummaryOutputValidationError, summaryRejections } from "../../contracts/analysis";

/** Detailed projector errors are for local validation; only reason is public. */
export class SummaryDraftValidationError extends Error {
  readonly reason: "claims" | "citation" | "action" | "compression";

  constructor(reason: SummaryDraftValidationError["reason"], detail: string) {
    super(detail);
    this.reason = reason;
  }
}
