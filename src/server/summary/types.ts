import type { Principal } from "../../contracts/workspace";

export type SummaryScope = {
  principal: Principal;
  workspaceId: string;
};

export type JobInput = SummaryScope & { jobId: string };
export type NoteInput = SummaryScope & { noteId: string };
