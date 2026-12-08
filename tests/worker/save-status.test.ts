import assert from "node:assert/strict";

import { projectSaveStatus } from "../../src/stores/save-status";

function edit(
  changes: Partial<Parameters<typeof projectSaveStatus>[0]> = {},
): Parameters<typeof projectSaveStatus>[0] {
  return {
    saving: false,
    hasPending: false,
    dirty: false,
    conflict: null,
    error: null,
    ...changes,
  };
}

assert.equal(projectSaveStatus(edit({ dirty: true })).label, "Unsaved changes");
assert.equal(projectSaveStatus(edit()).label, "Saved");

assert.equal(projectSaveStatus(edit({ saving: true, hasPending: true })).status, "saving");
assert.equal(projectSaveStatus(edit({ hasPending: true })).status, "uncertain");

assert.equal(projectSaveStatus(edit({ dirty: true, conflict: 4 })).status, "conflict");
assert.equal(projectSaveStatus(edit({ dirty: true, error: "Rejected" })).status, "failed");
