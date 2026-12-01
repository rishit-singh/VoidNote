import { z } from "zod";

import { assistantSendReceiptSchema } from "./index";

export const ASSISTANT_ADMISSION_REJECTED_MESSAGE =
  "This accepted turn could not be saved because conversation access or ordering changed.";

const rejectionReasonSchema = z.enum([
  "access_lost",
  "scope_missing",
  "order_changed",
  "identity_conflict",
]);

export type AdmissionExportRejectionReason = z.infer<typeof rejectionReasonSchema>;

export const assistantRejectedAdmissionSchema = z.object({
  receipt: assistantSendReceiptSchema.extend({
    status: z.literal("failed"),
    error: z.literal(ASSISTANT_ADMISSION_REJECTED_MESSAGE),
  }),
  reason: rejectionReasonSchema,
});

export type AssistantRejectedAdmission = z.infer<typeof assistantRejectedAdmissionSchema>;

/** A definitive rejection of this pinned export, never an unknown SQL outcome. */
export class AdmissionExportRejectedError extends Error {
  readonly reason: AdmissionExportRejectionReason;

  constructor(reason: AdmissionExportRejectionReason) {
    super(ASSISTANT_ADMISSION_REJECTED_MESSAGE);
    this.name = "AdmissionExportRejectedError";
    this.reason = reason;
  }
}
