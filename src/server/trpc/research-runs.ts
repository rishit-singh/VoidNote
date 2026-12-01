import "server-only";

import { z } from "zod";

import {
  requestResearchRunSchema,
  researchRunDetailSchema,
  researchRunListInputSchema,
  researchRunListItemSchema,
} from "@/contracts/research/runs";
import {
  cancelResearchRun,
  listResearchRunItems,
  listResearchRuns,
  readResearchRun,
  readResearchRunStatus,
  requestResearchRun,
  researchRunAvailability,
} from "@/server/research-runs";

import { authenticatedProcedure as procedure, router } from "./init";

const scope = z.object({ workspaceId: z.uuid(), runId: z.uuid() }).strict();
const listInput = researchRunListInputSchema.extend({
  workspaceId: z.uuid(),
  status: z.enum(["active", "finished", "all"]).default("active"),
  limit: z.number().int().min(1).max(20).default(6),
});

export const researchRunsRouter = router({
  availability: procedure
    .input(z.object({ workspaceId: z.uuid() }).strict())
    .output(z.object({ enabled: z.boolean(), reason: z.string().nullable() }))
    .query(() => researchRunAvailability()),
  request: procedure
    .input(
      requestResearchRunSchema.refine((input) => input.summaryOrigin === undefined, {
        path: ["summaryOrigin"],
        message: "Summary-origin research is admitted only from its saved assignment.",
      }),
    )
    .output(researchRunDetailSchema)
    .mutation(({ ctx, input }) => requestResearchRun(ctx.principal, input)),
  get: procedure
    .input(scope)
    .output(researchRunDetailSchema)
    .query(({ ctx, input }) => readResearchRun(ctx.principal, input.workspaceId, input.runId)),
  status: procedure
    .input(scope)
    .output(researchRunListItemSchema)
    .query(({ ctx, input }) =>
      readResearchRunStatus(ctx.principal, input.workspaceId, input.runId),
    ),
  listItems: procedure
    .input(listInput)
    .output(z.array(researchRunListItemSchema))
    .query(({ ctx, input: { workspaceId, ...filters } }) =>
      listResearchRunItems(ctx.principal, workspaceId, filters),
    ),
  list: procedure
    .input(listInput)
    .output(z.array(researchRunDetailSchema))
    .query(({ ctx, input: { workspaceId, ...filters } }) =>
      listResearchRuns(ctx.principal, workspaceId, filters),
    ),
  cancel: procedure
    .input(scope)
    .output(researchRunDetailSchema)
    .mutation(({ ctx, input }) => cancelResearchRun(ctx.principal, input.workspaceId, input.runId)),
});
