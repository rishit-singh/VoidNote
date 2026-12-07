import "server-only";

import { z } from "zod";

import { legacyResearchAdmissionPolicy } from "@/config/research-legacy";
import {
  requestResearchSchema,
  researchBatchSchema,
  researchScopeSchema,
  retryResearchSchema,
} from "@/contracts/research";
import { contactResearchHistoryEntrySchema } from "@/contracts/research/contact-history";
import {
  cancelContactResearch,
  listContactResearch,
  listContactResearchHistory,
  readContactResearch,
  requestContactResearch,
  researchPolicy,
  retryContactResearch,
} from "@/server/research";

import { authenticatedProcedure as procedure, router } from "./init";

export const researchRouter = router({
  contactHistory: procedure
    .input(z.object({ workspaceId: z.uuid(), personId: z.uuid() }).strict())
    .output(z.array(contactResearchHistoryEntrySchema))
    .query(({ ctx, input }) =>
      listContactResearchHistory(ctx.principal, input.workspaceId, input.personId),
    ),
  availability: procedure
    .input(z.object({ workspaceId: z.uuid() }).strict())
    .output(z.object({ enabled: z.boolean(), reason: z.string().nullable() }))
    .query(() => {
      if (!legacyResearchAdmissionPolicy.acceptNewCommands) {
        return {
          enabled: false,
          reason: "Legacy contact research is retired. Start new work through Research.",
        };
      }

      const enabled = researchPolicy() !== null;

      return {
        enabled,
        reason: enabled
          ? null
          : "Research needs configured public-source retrieval and an enabled model.",
      };
    }),
  request: procedure
    .input(requestResearchSchema)
    .output(researchBatchSchema)
    .mutation(({ ctx, input }) => requestContactResearch(ctx.principal, input)),
  get: procedure
    .input(researchScopeSchema)
    .output(researchBatchSchema)
    .query(({ ctx, input }) =>
      readContactResearch(ctx.principal, input.workspaceId, input.batchId),
    ),
  list: procedure
    .input(z.object({ workspaceId: z.uuid(), personId: z.uuid().optional() }).strict())
    .output(z.array(researchBatchSchema))
    .query(({ ctx, input }) =>
      listContactResearch(ctx.principal, input.workspaceId, input.personId),
    ),
  cancel: procedure
    .input(researchScopeSchema)
    .output(researchBatchSchema)
    .mutation(({ ctx, input }) =>
      cancelContactResearch(ctx.principal, input.workspaceId, input.batchId),
    ),
  retry: procedure
    .input(retryResearchSchema)
    .output(researchBatchSchema)
    .mutation(({ ctx, input }) => retryContactResearch(ctx.principal, input)),
});
