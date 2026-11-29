import type { ResearchRunDetail, ResearchRunExecutionKey } from "../../contracts/research/runs";
import { WorkspaceError } from "../../contracts/workspace";
import type { Database } from "../repository";
import { createResearchAgentOperationsRepository } from "./agent-operations";
import { createResearchRunsRepository } from "./runs";

function fingerprint(value: unknown): string {
  const canonical = (entry: unknown): string => {
    if (Array.isArray(entry)) {
      return `[${entry.map(canonical).join(",")}]`;
    }

    if (entry !== null && typeof entry === "object") {
      return `{${Object.entries(entry)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
        .join(",")}}`;
    }

    return JSON.stringify(entry) ?? "null";
  };

  return createHash("sha256")
    .update(canonical(publishReportInputSchema.parse(value)))
    .digest("hex");
}

/** A committed acknowledgement is historical; source edits cannot undo it. */
export async function replayResearchAgentPublication(
  db: Database,
  key: ResearchRunExecutionKey & { operationId: string },
  request: unknown,
) {
  const receipt = await createResearchAgentOperationsRepository(db).get(key);

  if (receipt?.state !== "completed" || receipt.kind !== "tool") {
    return null;
  }

  const payload = receipt.payload as { tool?: string; requestFingerprint?: string };

  // Old pinned receipts did not retain the original request fingerprint.
  if (payload.tool !== "publish_report" || !payload.requestFingerprint) {
    return null;
  }

  if (payload.requestFingerprint !== fingerprint(request)) {
    throw new WorkspaceError("conflict", "Publication identity was reused with another request.");
  }

  return { published: true as const, receiptId: key.operationId };
}

/**
 * Findings, report, activity event and the publication receipt share one commit.
 * Retrying this local transaction is safe; it never calls an external provider.
 */
export async function publishResearchAgentReport(
  db: Database,
  key: ResearchRunExecutionKey & { operationId: string },
  report: NonNullable<ResearchRunDetail["report"]>,
  request?: unknown,
) {
  return db.transaction(async (tx) => {
    const operations = createResearchAgentOperationsRepository(tx);

    const existing = await operations.get(key);

    const legacyReceipt =
      existing && !(existing.payload as { requestFingerprint?: string }).requestFingerprint;

    const receipt = await operations.prepare(key, {
      kind: "tool",
      payload: {
        tool: "publish_report",
        report,
        ...(request === undefined || legacyReceipt
          ? {}
          : { requestFingerprint: fingerprint(request) }),
      },
    });

    if (!receipt) {
      throw new WorkspaceError("conflict", "Publication could not be prepared.");
    }

    if (receipt.state === "completed") {
      return { published: true as const, receiptId: key.operationId };
    }

    const claimed = await operations.claim(key);

    if (claimed.status !== "claimed") {
      throw new WorkspaceError("conflict", "Publication has an unresolved operation receipt.");
    }

    const runs = createResearchRunsRepository(tx);

    for (const finding of report.findings) {
      if (!(await runs.saveQuestionFinding(key, finding.questionId, finding))) {
        throw new WorkspaceError("conflict", "The research question cannot be published.");
      }
    }

    if (!(await runs.finish(key, { status: "completed", report }))) {
      throw new WorkspaceError("conflict", "The research run cannot be published.");
    }

    const result = { published: true as const, receiptId: key.operationId };

    await operations.complete(key, { result });

    return result;
  });
}

import { createHash } from "node:crypto";

import { publishReportInputSchema } from "../../contracts/research/agent";
