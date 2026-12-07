import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

void test("module checker resolves visibility and ratchets exact runtime edges", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "voidnote-module-check-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const checker = "scripts/check-module-boundaries.ts";

  async function write(file: string, contents: string) {
    const destination = path.join(root, file);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, contents);
  }

  async function policy(legacy: string) {
    await write(
      "scripts/module-boundary-policy.ts",
      `export const moduleBoundaries = [{ root: "src/domain", publicFiles: ["index.ts", "wire.ts"] }];
       export const legacyBoundaries = [${legacy}];`,
    );
  }

  function check(expectedStatus: number) {
    const result = spawnSync(process.execPath, [checker], { cwd: root, encoding: "utf8" });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, expectedStatus, output);
    return output;
  }

  await policy("");
  await copyFile(
    new URL("./check-module-boundaries.ts", import.meta.url),
    path.join(root, checker),
  );
  await symlink(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    path.join(root, "node_modules"),
  );
  await write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        module: "ESNext",
        moduleResolution: "bundler",
        paths: { "@/*": ["./src/*"] },
      },
    }),
  );
  await write("src/domain/index.ts", 'export { value, default } from "./private";');
  await write("src/domain/wire.ts", 'export type { Shape } from "./private";');
  await write(
    "src/domain/private.ts",
    "export const value = 1; export type Shape = number; export default { value };",
  );
  await write("src/domain/nested/index.ts", "export const other = 2;");
  await write("src/cycle-a.ts", 'export { backing } from "./cycle-b"; export type Model = number;');
  await write(
    "src/cycle-b.ts",
    'import { type Model } from "./cycle-a"; export type { Model } from "./cycle-a"; export const backing: Model = 1;',
  );
  await write("src/alias.ts", 'import { value } from "@/domain";');
  await write("src/relative.ts", 'export { value } from "./domain/index.js";');
  await write("src/default.ts", 'import domain from "@/domain"; export default domain;');
  await write("src/wire.ts", 'export const loadWire = () => import("@/domain/wire");');
  check(0);

  await write("src/alias.ts", 'import { value } from "@/domain/private";');
  await write("src/relative.ts", 'export { value } from "./domain/private.js";');
  await write("src/type-re-export.ts", 'export type { Shape } from "@/domain/private";');
  await write("src/type.ts", 'export type Shape = import("./domain/private").Shape;');
  await write(
    "src/wire.ts",
    "export const loadNested = () => import((`@/domain/nested` as const));",
  );
  await write("src/domain/nested/internal.ts", 'import { other } from "./index";');
  await write(
    "src/cycle-b.ts",
    'import { type Model, backing as value } from "./cycle-a"; export const backing: Model = value;',
  );
  const forbidden = check(1);
  assert.match(forbidden, /alias\.ts:1 \[private-import\] import .*src\/domain\/private\.ts/);
  assert.match(forbidden, /relative\.ts:1 \[private-import\] re-export .*src\/domain\/private\.ts/);
  assert.match(forbidden, /type-re-export\.ts:1 \[private-import\] type re-export/);
  assert.match(forbidden, /type\.ts:1 \[private-import\] type /);
  assert.match(forbidden, /wire\.ts:1 \[private-import\] dynamic import .*nested\/index\.ts/);
  assert.match(forbidden, /nested\/internal\.ts:1 \[own-barrel\]/);
  assert.match(forbidden, /cycle-a\.ts:1 \[runtime-cycle\] re-export/);
  assert.match(forbidden, /cycle-b\.ts:1 \[runtime-cycle\] import/);

  await policy(`{
    rule: "private-import", owner: "Fixture", removeWhen: "Migrate the old importer.",
    edges: [["src/alias.ts", "src/domain/private.ts"]]
  }`);
  await write("src/alias.ts", 'import { value } from "./domain/private";');
  await write("src/new-importer.ts", 'import { value } from "./domain/private";');
  await write("src/cycle-b.ts", 'export const backing = () => import("./cycle-a");');
  const ratchet = check(1);
  assert.doesNotMatch(ratchet, /alias\.ts:1|Stale legacy boundary/);
  assert.match(ratchet, /new-importer\.ts:1 \[private-import\] import/);
  assert.match(ratchet, /cycle-b\.ts:1 \[runtime-cycle\] dynamic import/);
  await write("src/alias.ts", 'import { value } from "@/domain";');
  assert.match(check(1), /Stale legacy boundary: .*src\/alias\.ts -> src\/domain\/private\.ts/);
});
