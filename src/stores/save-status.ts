export type SaveStatus = "saving" | "uncertain" | "conflict" | "failed" | "dirty" | "saved";

/** Present durable edit state without treating a debounce or lost response as success/failure. */
export function projectSaveStatus(edit: {
  saving: boolean;
  hasPending: boolean;
  dirty: boolean;
  conflict: number | null;
  error: string | null;
}): {
  status: SaveStatus;
  label: string;
} {
  if (edit.conflict !== null) {
    return { status: "conflict", label: "Conflict needs review" };
  }

  if (edit.saving) {
    return { status: "saving", label: "Saving…" };
  }

  if (edit.hasPending) {
    return { status: "uncertain", label: "Save outcome unknown" };
  }

  if (edit.error) {
    return { status: "failed", label: "Save failed" };
  }

  if (edit.dirty) {
    return { status: "dirty", label: "Unsaved changes" };
  }

  return { status: "saved", label: "Saved" };
}
