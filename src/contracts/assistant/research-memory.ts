import { WorkspaceError } from "../workspace";

/** A delayed automatic memory delivery cannot become current by retrying. */
export class ObsoleteResearchMemorySourceError extends WorkspaceError {
  readonly reason: "summary-source" | "profile-revision";

  constructor(reason: "summary-source" | "profile-revision") {
    super("conflict", `Research memory source is obsolete: ${reason}`);
    this.reason = reason;
    this.name = "ObsoleteResearchMemorySourceError";
  }
}
