import { and, eq } from "drizzle-orm";

import { idSchema, type Principal, WorkspaceError } from "../../contracts/workspace";
import type { Database } from "../repository";
import { workspaceMemberships, workspaces } from "../schema";

export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

// Both readers and writers retain these fences through their database transaction.
export async function membershipError(tx: Transaction, principal: Principal, workspaceId: string) {
  idSchema.parse(principal.id);
  idSchema.parse(workspaceId);
  const [member] = await tx
    .select({ revokedAt: workspaceMemberships.revokedAt, deletedAt: workspaces.deletedAt })
    .from(workspaceMemberships)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, principal.id),
      ),
    )
    .for("share", { of: [workspaceMemberships, workspaces] })
    .limit(1);

  return !member || member.revokedAt || member.deletedAt
    ? new WorkspaceError("forbidden", "Workspace access denied.")
    : null;
}
