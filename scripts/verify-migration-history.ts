import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const parents = ["96bafc4", "5be41cb"] as const;
const read = (path: string) => readFileSync(`${root}/${path}`, "utf8");
const original = (ref: string, path: string) =>
  execFileSync("git", ["show", `${ref}:${path}`], {
    cwd: root,
    encoding: "utf8",
  });

type Entry = {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
};
type Snapshot = {
  id: string;
  prevId: string;
  tables: Record<string, unknown>;
};

const journal = JSON.parse(read("drizzle/meta/_journal.json")) as {
  entries: Entry[];
};
const byTag = new Map(journal.entries.map((entry) => [entry.tag, entry]));
assert.equal(byTag.size, journal.entries.length, "duplicate migration tag");
assert.equal(journal.entries.length, 25);

for (const ref of parents) {
  const previous = JSON.parse(original(ref, "drizzle/meta/_journal.json")) as {
    entries: Entry[];
  };
  for (const entry of previous.entries) {
    const merged = byTag.get(entry.tag);
    assert.ok(merged, `missing migration ${entry.tag}`);
    assert.deepEqual(
      { ...merged, idx: entry.idx },
      entry,
      `changed historical journal identity: ${entry.tag}`,
    );
    const path = `drizzle/${entry.tag}.sql`;
    assert.equal(read(path), original(ref, path), `changed applied SQL: ${path}`);
  }
}

journal.entries.forEach((entry, index) => {
  assert.equal(entry.idx, index, "non-contiguous journal index");
  assert.ok(read(`drizzle/${entry.tag}.sql`).length > 0);
  if (index > 0) {
    assert.ok(entry.when > journal.entries[index - 1]!.when);
  }
});
assert.deepEqual(
  readdirSync(`${root}/drizzle`)
    .filter((name) => name.endsWith(".sql"))
    .sort(),
  journal.entries.map((entry) => `${entry.tag}.sql`).sort(),
  "orphaned SQL or missing migration",
);
assert.equal(
  createHash("sha256").update(read("drizzle/0007_note_title_counters.sql")).digest("hex"),
  "0b813c127cf742520d197b9d87a83df6fb3565ca0849a94026950d6b435b7269",
);

const archive = read("drizzle/history/main/0007_snapshot.json");
assert.equal(archive, original(parents[0], "drizzle/meta/0007_snapshot.json"));
for (let index = 0; index <= 22; index++) {
  const path = `drizzle/meta/${String(index).padStart(4, "0")}_snapshot.json`;
  assert.equal(read(path), original(parents[1], path));
}
const snapshots = readdirSync(`${root}/drizzle/meta`)
  .filter((name) => name.endsWith("_snapshot.json"))
  .sort()
  .map((name) => JSON.parse(read(`drizzle/meta/${name}`)) as Snapshot);
assert.equal(snapshots.length, 24);
assert.equal(new Set(snapshots.map((snapshot) => snapshot.id)).size, 24);
snapshots.slice(1).forEach((snapshot, index) => {
  assert.equal(snapshot.prevId, snapshots[index]!.id, "broken snapshot ancestry");
});
const latest = snapshots.at(-1)!;
const previous = snapshots.at(-2)!;
const main = JSON.parse(archive) as Snapshot;
assert.deepEqual(latest, {
  ...previous,
  id: latest.id,
  prevId: previous.id,
  tables: {
    ...previous.tables,
    "public.note_title_counters": main.tables["public.note_title_counters"],
  },
});

const pendingAfter = (timestamp: number) =>
  journal.entries.filter((entry) => entry.when > timestamp).map((entry) => entry.tag);
const bridge = "0023_note_title_counters_bridge";
assert.equal(journal.entries.at(-1)!.tag, bridge);
assert.deepEqual(
  pendingAfter(1795051280628),
  journal.entries.slice(8).map((entry) => entry.tag),
);
assert.deepEqual(pendingAfter(byTag.get("0021_research_agent_operations")!.when), [
  "0022_usage_receipts",
  bridge,
]);
assert.deepEqual(pendingAfter(byTag.get("0022_usage_receipts")!.when), [bridge]);
console.log(
  "PASS: 25 journal entries; immutable parent SQL/timestamps; original production hash; archived main snapshot; intact research ancestry; merged snapshot; production/staging timestamp selection.",
);
