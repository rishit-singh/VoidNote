import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

// Each SQL suite owns an empty dedicated database and closes its own client.
// Separate processes avoid reusing an ended fixture singleton across test files;
// serial execution preserves the database ownership/teardown contract.
const entries = await readdir("tests/db", { recursive: true, withFileTypes: true });
const files = entries
  .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
  .map((entry) => join(entry.parentPath, entry.name))
  .sort();

if (files.length === 0) {
  throw new Error("No database test suites found under tests/db.");
}

const failures: string[] = [];

for (const file of files) {
  const result = spawnSync(process.execPath, ["test", "--timeout", "30000", file], {
    stdio: "inherit",
    env: process.env,
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    failures.push(file);
  }
}

if (failures.length > 0) {
  console.error(`Failed database suites:\n${failures.join("\n")}`);
  process.exit(1);
}
