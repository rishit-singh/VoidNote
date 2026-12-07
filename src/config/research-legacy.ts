/** Admission only. Existing batches retain their pinned execution policy and
 * original provider operation identities while reconciliation drains them. */
export type LegacyResearchAdmissionPolicy = Readonly<{
  acceptNewCommands: boolean;
}>;

export const legacyResearchAdmissionPolicy: LegacyResearchAdmissionPolicy = Object.freeze({
  acceptNewCommands: false,
});
