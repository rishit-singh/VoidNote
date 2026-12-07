import "server-only";

import { type Principal, sessionSchema } from "@/contracts/workspace";
import { withDatabase } from "@/db/client";
import { createWorkspaceRepository } from "@/db/repository";

async function read({ principal }: { principal: Principal }) {
  const workspace = await withDatabase((db) =>
    createWorkspaceRepository(db).ensureWorkspace(principal),
  );

  return sessionSchema.parse({ user: principal, workspace });
}

const session = { read };

export default session;
