import { and, eq, sql } from "drizzle-orm";

import { idSchema, WorkspaceError } from "../../contracts/workspace";
import { createInferenceRepository } from "../inference";
import { inferenceReceipts } from "../inference-schema";
import type { Database } from "../repository";
import { analysisJobs, summaryInferenceReservations } from "../schema";
import { serviceBudgetOperations } from "../service-budget-schema";
import { createServiceBudgetRepository } from "../service-budgets";
import { createSummaryBudgetRepository } from "../summary-budget";
import { inferenceUsage, serviceUsage, type UsageServiceProvider } from "../usage-schema";

export type ClaimInference = {
  workspaceId: string;
  requestId: string;
  model: string;
  inputTokenBound: number;
  maxOutputTokens: number;
};

export type RecordInference = {
  workspaceId: string;
  requestId: string;
  inputTokens: number;
  outputTokens: number;
};

export type ClaimService = {
  workspaceId: string;
  provider: UsageServiceProvider;
  operationId: string;
  maximumUnits?: number;
};

export type RecordService = {
  workspaceId: string;
  provider: UsageServiceProvider;
  operationId: string;
  actualUnits: number;
};

export type ServiceUsageClaim = {
  status: "created" | "existing-held" | "settled";
  operation: typeof serviceUsage.$inferSelect;
};

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

function validIds(...ids: string[]) {
  return ids.every((id) => idSchema.safeParse(id).success);
}

function validCount(value: number, maximum = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function validInferenceClaim(input: ClaimInference) {
  return (
    validIds(input.workspaceId, input.requestId) &&
    typeof input.model === "string" &&
    input.model.length >= 1 &&
    input.model.length <= 256 &&
    validCount(input.inputTokenBound, 2_147_483_647) &&
    validCount(input.maxOutputTokens, 2_147_483_647)
  );
}

function validService(input: Pick<ClaimService, "workspaceId" | "provider" | "operationId">) {
  return (
    validIds(input.workspaceId, input.operationId) &&
    (input.provider === "firecrawl" || input.provider === "composio")
  );
}

function inferenceIdentity(input: Pick<ClaimInference, "workspaceId" | "requestId">) {
  return and(
    eq(inferenceUsage.workspaceId, input.workspaceId),
    eq(inferenceUsage.requestId, input.requestId),
  );
}

function serviceIdentity(input: Pick<ClaimService, "workspaceId" | "provider" | "operationId">) {
  return and(
    eq(serviceUsage.workspaceId, input.workspaceId),
    eq(serviceUsage.provider, input.provider),
    eq(serviceUsage.operationId, input.operationId),
  );
}

async function lockInference(
  tx: Transaction,
  input: Pick<ClaimInference, "workspaceId" | "requestId">,
) {
  // Summary admission historically locks the job. Keep job → request ordering;
  // ordinary inference requests have no matching job row.
  await tx
    .select({ id: analysisJobs.id })
    .from(analysisJobs)
    .where(
      and(eq(analysisJobs.workspaceId, input.workspaceId), eq(analysisJobs.id, input.requestId)),
    )
    .for("update");
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`inference:${input.workspaceId}:${input.requestId}`}, 0))`,
  );
}

async function lockService(
  tx: Transaction,
  input: Pick<ClaimService, "workspaceId" | "provider" | "operationId">,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`service-budget:${input.workspaceId}:${input.provider}:${input.operationId}`}, 0))`,
  );
}

async function legacyInference(
  tx: Transaction,
  input: Pick<ClaimInference, "workspaceId" | "requestId">,
) {
  const [receipt] = await tx
    .select()
    .from(inferenceReceipts)
    .where(
      and(
        eq(inferenceReceipts.workspaceId, input.workspaceId),
        eq(inferenceReceipts.requestId, input.requestId),
      ),
    );
  return receipt;
}

async function legacySummary(
  tx: Transaction,
  input: Pick<ClaimInference, "workspaceId" | "requestId">,
) {
  const [receipt] = await tx
    .select()
    .from(summaryInferenceReservations)
    .where(
      and(
        eq(summaryInferenceReservations.workspaceId, input.workspaceId),
        eq(summaryInferenceReservations.jobId, input.requestId),
      ),
    );
  return receipt;
}

async function legacyService(
  tx: Transaction,
  input: Pick<ClaimService, "workspaceId" | "provider" | "operationId">,
) {
  const [operation] = await tx
    .select()
    .from(serviceBudgetOperations)
    .where(
      and(
        eq(serviceBudgetOperations.workspaceId, input.workspaceId),
        eq(serviceBudgetOperations.provider, input.provider),
        eq(serviceBudgetOperations.operationId, input.operationId),
      ),
    );
  return operation;
}

async function settleInferenceUsage(
  tx: Transaction,
  receipt: typeof inferenceUsage.$inferSelect,
  usage: Pick<RecordInference, "inputTokens" | "outputTokens">,
) {
  if (receipt.settledAt !== null) {
    if (receipt.inputTokens !== usage.inputTokens || receipt.outputTokens !== usage.outputTokens) {
      throw new WorkspaceError("conflict", "Inference usage conflicts with its receipt.");
    }
    return;
  }

  await tx
    .update(inferenceUsage)
    .set({
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      settledAt: new Date(),
    })
    .where(inferenceIdentity(receipt));
}

export function createUsageRepository(db: Database) {
  return {
    async claimInference(input: ClaimInference) {
      if (!validInferenceClaim(input)) {
        throw new WorkspaceError("conflict", "Inference claim is invalid.");
      }
      return db.transaction(async (tx) => {
        await lockInference(tx, input);
        const [existing] = await tx.select().from(inferenceUsage).where(inferenceIdentity(input));
        if (existing || (await legacyInference(tx, input)) || (await legacySummary(tx, input))) {
          throw new WorkspaceError("conflict", "Inference request was already admitted.");
        }
        const [receipt] = await tx.insert(inferenceUsage).values(input).returning();
        if (!receipt) {
          throw new WorkspaceError("conflict", "Inference claim could not be saved.");
        }
        return receipt;
      });
    },

    /** Write back a durably admitted native request; never authorizes dispatch. */
    async exportInference({
      claim,
      usage,
    }: {
      claim: ClaimInference;
      usage?: Pick<RecordInference, "inputTokens" | "outputTokens"> | undefined;
    }): Promise<void> {
      if (!validInferenceClaim(claim)) {
        throw new WorkspaceError("conflict", "Inference claim is invalid.");
      }
      if (
        usage !== undefined &&
        (!validCount(usage.inputTokens, 2_147_483_647) ||
          !validCount(usage.outputTokens, 2_147_483_647))
      ) {
        throw new WorkspaceError("conflict", "Inference usage is invalid.");
      }

      await db.transaction(async (tx) => {
        await lockInference(tx, claim);
        if ((await legacyInference(tx, claim)) || (await legacySummary(tx, claim))) {
          throw new WorkspaceError("conflict", "Inference export conflicts with a legacy receipt.");
        }

        const [existing] = await tx.select().from(inferenceUsage).where(inferenceIdentity(claim));
        if (
          existing &&
          (existing.model !== claim.model ||
            existing.inputTokenBound !== claim.inputTokenBound ||
            existing.maxOutputTokens !== claim.maxOutputTokens)
        ) {
          throw new WorkspaceError("conflict", "Inference export conflicts with its claim.");
        }

        if (!existing) {
          await tx.insert(inferenceUsage).values({
            ...claim,
            ...(usage && {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              settledAt: new Date(),
            }),
          });
          return;
        }
        if (!usage) {
          return;
        }
        await settleInferenceUsage(tx, existing, usage);
      });
    },

    /** Complete provider totals only. Missing usage must remain unknown. */
    async recordInference(input: RecordInference): Promise<void> {
      if (
        !validIds(input.workspaceId, input.requestId) ||
        !validCount(input.inputTokens, 2_147_483_647) ||
        !validCount(input.outputTokens, 2_147_483_647)
      ) {
        throw new WorkspaceError("conflict", "Inference usage is invalid.");
      }
      const legacy = await db.transaction(async (tx) => {
        await lockInference(tx, input);
        const [receipt] = await tx.select().from(inferenceUsage).where(inferenceIdentity(input));
        if (!receipt) {
          if (await legacyInference(tx, input)) return "inference" as const;
          if (await legacySummary(tx, input)) return "summary" as const;
          throw new WorkspaceError("conflict", "Inference usage has no matching claim.");
        }
        await settleInferenceUsage(tx, receipt, input);
      });
      // Old identities are immutable. Their own locked settlement reconciles
      // pinned historical accounting without creating a second usage receipt.
      if (legacy === "inference") {
        await createInferenceRepository(db).settle(input);
      } else if (legacy === "summary") {
        await createSummaryBudgetRepository(db).settle({
          workspaceId: input.workspaceId,
          jobId: input.requestId,
          inputTokens: input.inputTokens,
          outputTokens: input.outputTokens,
        });
      }
    },

    async claimService(input: ClaimService): Promise<ServiceUsageClaim> {
      if (
        !validService(input) ||
        (input.maximumUnits !== undefined && !validCount(input.maximumUnits))
      ) {
        throw new WorkspaceError("conflict", "Service claim is invalid.");
      }
      return db.transaction(async (tx) => {
        await lockService(tx, input);
        const [existing] = await tx.select().from(serviceUsage).where(serviceIdentity(input));
        const operation = existing ?? (await legacyService(tx, input));
        if (operation) {
          return {
            status: operation.settledAt === null ? "existing-held" : "settled",
            operation,
          };
        }
        const [created] = await tx.insert(serviceUsage).values(input).returning();
        if (!created) {
          throw new WorkspaceError("conflict", "Service claim could not be saved.");
        }
        return { status: "created", operation: created };
      });
    },

    async recordService(input: RecordService): Promise<void> {
      if (!validService(input) || !validCount(input.actualUnits)) {
        throw new WorkspaceError("conflict", "Service usage is invalid.");
      }
      const settleLegacy = await db.transaction(async (tx) => {
        await lockService(tx, input);
        const [receipt] = await tx.select().from(serviceUsage).where(serviceIdentity(input));
        const old = receipt ? undefined : await legacyService(tx, input);
        const operation = receipt ?? old;
        if (!operation) {
          throw new WorkspaceError("conflict", "Service usage has no matching claim.");
        }
        if (operation.settledAt !== null) {
          if (operation.actualUnits !== input.actualUnits) {
            throw new WorkspaceError("conflict", "Service usage conflicts with its receipt.");
          }
          return false;
        }
        if (old) {
          if (input.actualUnits <= old.maximumUnits) return true;
          // Historical CHECK constraints forbid over-estimate settlement.
          // Preserve that hold verbatim and store the authoritative receipt here.
          // This row supersedes the old operation for reads, never adds usage.
          await tx.insert(serviceUsage).values({
            ...input,
            maximumUnits: old.maximumUnits,
            createdAt: old.createdAt,
            settledAt: new Date(),
          });
        } else {
          await tx
            .update(serviceUsage)
            .set({
              actualUnits: input.actualUnits,
              settledAt: new Date(),
            })
            .where(serviceIdentity(input));
        }
        return false;
      });
      if (settleLegacy) {
        await createServiceBudgetRepository(db).settle(input);
      }
    },
  };
}
