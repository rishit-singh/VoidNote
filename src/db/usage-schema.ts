import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { workspaces } from "./schema";

const time = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });
const units = (name: string) => bigint(name, { mode: "number" });

export type UsageServiceProvider = "firecrawl" | "composio";

/** Execution identities survive unknown provider outcomes. Bounds are metadata,
 * never an allowance; actual usage is recorded only from authoritative receipts. */
export const inferenceUsage = pgTable(
  "inference_usage",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    requestId: uuid("request_id").notNull(),
    model: text("model").notNull(),
    inputTokenBound: integer("input_token_bound").notNull(),
    maxOutputTokens: integer("max_output_tokens").notNull(),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    createdAt: time("created_at").notNull().defaultNow(),
    settledAt: time("settled_at"),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.requestId] }),
    check("inference_usage_model", sql`length(${t.model}) between 1 and 256`),
    check("inference_usage_bounds", sql`${t.inputTokenBound} >= 0 and ${t.maxOutputTokens} >= 0`),
    check(
      "inference_usage_settlement",
      sql`(
      ${t.settledAt} is null and ${t.inputTokens} is null and ${t.outputTokens} is null
    ) or (
      ${t.settledAt} is not null and ${t.inputTokens} is not null and ${t.outputTokens} is not null
      and ${t.inputTokens} >= 0 and ${t.outputTokens} >= 0
    )`,
    ),
  ],
).enableRLS();

export const serviceUsage = pgTable(
  "service_usage",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    provider: text("provider").$type<UsageServiceProvider>().notNull(),
    operationId: uuid("operation_id").notNull(),
    maximumUnits: units("maximum_units"),
    actualUnits: units("actual_units"),
    createdAt: time("created_at").notNull().defaultNow(),
    settledAt: time("settled_at"),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.provider, t.operationId] }),
    check("service_usage_provider", sql`${t.provider} in ('firecrawl','composio')`),
    check(
      "service_usage_estimate",
      sql`${t.maximumUnits} is null or ${t.maximumUnits} between 0 and 9007199254740991`,
    ),
    check(
      "service_usage_settlement",
      sql`(
      ${t.actualUnits} is null and ${t.settledAt} is null
    ) or (
      ${t.actualUnits} is not null and ${t.actualUnits} between 0 and 9007199254740991
      and ${t.settledAt} is not null
    )`,
    ),
  ],
).enableRLS();
