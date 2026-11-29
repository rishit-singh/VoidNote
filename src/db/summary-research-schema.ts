import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import type { ResearchRunPolicy } from "../config/research-runs";
import type { SummaryResearchStatus } from "../contracts/analysis/research-targets";
import type { RequestResearchRun } from "../contracts/research/runs";
import { noteSummaries } from "./schema";
import { researchRuns } from "./research-runs-schema";

export type SummaryResearchTargetStatus = SummaryResearchStatus["targets"][number]["status"];

/** Admission ledger only; findings remain canonical research_runs records. */
export const summaryResearchTargets = pgTable(
  "summary_research_targets",
  {
    workspaceId: uuid("workspace_id").notNull(),
    summaryId: uuid("summary_id").notNull(),
    key: text("key").notNull(),
    kind: text("kind").$type<"person" | "claim" | "assignment" | "coverage">().notNull(),
    status: text("status").$type<SummaryResearchTargetStatus>().notNull(),
    targetKeys: jsonb("target_keys").$type<string[]>().notNull().default([]),
    personIds: jsonb("person_ids").$type<string[]>().notNull().default([]),
    commandId: uuid("command_id"),
    runId: uuid("run_id"),
    payload: jsonb("payload").$type<RequestResearchRun>(),
    policy: jsonb("policy").$type<ResearchRunPolicy>(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.summaryId, t.key] }),
    foreignKey({
      columns: [t.workspaceId, t.summaryId],
      foreignColumns: [noteSummaries.workspaceId, noteSummaries.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.runId],
      foreignColumns: [researchRuns.workspaceId, researchRuns.id],
    }),
    check(
      "summary_research_target_kind",
      sql`${t.kind} in ('person','claim','assignment','coverage')`,
    ),
    check(
      "summary_research_target_status",
      sql`${t.status} in ('pending','admitted','unresolved','no-checkable-claims','blocked','obsolete','incomplete','complete','historical')`,
    ),
    check(
      "summary_research_target_payload_bound",
      sql`${t.payload} is null or octet_length(${t.payload}::text) <= 50000`,
    ),
  ],
).enableRLS();
