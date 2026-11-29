import { z } from "zod";

import { researchItemSchema } from "./index";
import { researchRunDetailSchema } from "./runs";

export const contactResearchHistoryEntrySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("batch"),
    batchId: z.uuid(),
    createdAt: z.iso.datetime(),
    canCancel: z.boolean(),
    item: researchItemSchema,
  }),
  z.object({ kind: z.literal("run"), run: researchRunDetailSchema }),
]);
export type ContactResearchHistoryEntry = z.infer<typeof contactResearchHistoryEntrySchema>;
