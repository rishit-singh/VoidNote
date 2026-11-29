import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const root = fileURLToPath(new URL("../", import.meta.url));
const url = new URL(process.env.TEST_DATABASE_URL ?? "");
assert.equal(url.hostname, "127.0.0.1", "local database only");
assert.equal(url.port, "55437", "exclusive local test slot only");
assert.ok(url.pathname.endsWith("_test"), "test database required");
const admin = postgres(url.toString(), { max: 1, onnotice: () => {} });
const temporary = mkdtempSync(join(tmpdir(), "voidnote-migration-history-"));
type Entry = { tag: string; when: number };
const merged = (
  JSON.parse(readFileSync(join(root, "drizzle/meta/_journal.json"), "utf8")) as {
    entries: Entry[];
  }
).entries;
const hash = (sql: string) => createHash("sha256").update(sql).digest("hex");
const source = (ref: string, path: string) =>
  execFileSync("git", ["show", `${ref}:${path}`], { cwd: root, encoding: "utf8" });
let freshSchema: unknown;

try {
  for (const scenario of ["fresh", "production", "staging"] as const) {
    const database = `voidnote_${scenario}_${randomUUID().replaceAll("-", "")}_test`;
    await admin.unsafe(`CREATE DATABASE "${database}"`);
    const target = new URL(url);
    target.pathname = `/${database}`;
    const sql = postgres(target.toString(), { max: 1, onnotice: () => {} });
    try {
      await sql`CREATE SCHEMA auth`;
      await sql`CREATE TABLE auth.users (id uuid PRIMARY KEY)`;
      const db = drizzle(sql);
      let baseline: Entry[] = [];
      let before: { hash: string; created_at: string }[] = [];
      if (scenario !== "fresh") {
        const ref = scenario === "production" ? "96bafc4" : "5be41cb";
        const journal = JSON.parse(source(ref, "drizzle/meta/_journal.json")) as {
          entries: Entry[];
        };
        if (scenario === "staging") journal.entries = journal.entries.slice(0, 22);
        baseline = journal.entries;
        const folder = join(temporary, scenario);
        mkdirSync(join(folder, "meta"), { recursive: true });
        writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify(journal));
        for (const entry of baseline) {
          writeFileSync(join(folder, `${entry.tag}.sql`), source(ref, `drizzle/${entry.tag}.sql`));
        }
        await migrate(db, { migrationsFolder: folder });
        before =
          await sql`SELECT hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY created_at`;
        assert.deepEqual(
          [...before],
          baseline.map((entry) => ({
            hash: hash(source(ref, `drizzle/${entry.tag}.sql`)),
            created_at: String(entry.when),
          })),
        );
        if (scenario === "production") {
          assert.equal(
            before.at(-1)!.hash,
            "0b813c127cf742520d197b9d87a83df6fb3565ca0849a94026950d6b435b7269",
          );
        } else {
          const [table] = await sql`SELECT to_regclass('public.note_title_counters') AS name`;
          assert.ok(table);
          assert.equal(table.name, null, "staging must start without counters");
        }
      }
      const owner = randomUUID();
      const workspace = randomUUID();
      const seedCounter = async () => {
        await sql`INSERT INTO auth.users (id) VALUES (${owner})`;
        await sql`INSERT INTO public.user_profiles (id) VALUES (${owner})`;
        await sql`INSERT INTO public.workspaces (id, owner_id) VALUES (${workspace}, ${owner})`;
        await sql`INSERT INTO public.note_title_counters VALUES (${workspace}, 41)`;
      };
      if (scenario === "production") await seedCounter();
      await migrate(db, { migrationsFolder: join(root, "drizzle") });
      const after =
        await sql`SELECT hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY created_at`;
      const expected = [
        ...before,
        ...merged
          .filter((entry) => entry.when > (baseline.at(-1)?.when ?? 0))
          .map((entry) => ({
            hash: hash(readFileSync(join(root, `drizzle/${entry.tag}.sql`), "utf8")),
            created_at: String(entry.when),
          })),
      ];
      assert.deepEqual([...after], expected, "migration receipts must preserve authentic history");
      if (scenario !== "production") await seedCounter();
      const bridge = readFileSync(
        join(root, "drizzle/0023_note_title_counters_bridge.sql"),
        "utf8",
      );
      for (let replay = 0; replay < 2; replay++) {
        for (const statement of bridge.split("--> statement-breakpoint")) {
          await sql.unsafe(statement);
        }
      }
      const [counter] =
        await sql`SELECT last_number FROM public.note_title_counters WHERE workspace_id = ${workspace}`;
      assert.ok(counter);
      assert.equal(counter.last_number, 41);
      await assert.rejects(
        sql`UPDATE public.note_title_counters SET last_number = 0 WHERE workspace_id = ${workspace}`,
        (error: unknown) => (error as { code: string }).code === "23514",
      );
      await assert.rejects(
        sql`INSERT INTO public.note_title_counters VALUES (${randomUUID()}, 1)`,
        (error: unknown) => (error as { code: string }).code === "23503",
      );
      await migrate(db, { migrationsFolder: join(root, "drizzle") });
      const receipts =
        await sql`SELECT hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY created_at`;
      assert.deepEqual([...receipts], expected, "repeat migrate must be a no-op");
      const schema = {
        columns: [
          ...(await sql`SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
          FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`),
        ],
        constraints: [
          ...(await sql`SELECT c.relname, k.conname, pg_get_constraintdef(k.oid) AS definition
          FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' ORDER BY c.relname, k.conname`),
        ],
        indexes: [
          ...(await sql`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY tablename, indexname`),
        ],
        tables: [
          ...(await sql`SELECT c.relname, c.relrowsecurity, c.relacl::text
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY c.relname`),
        ],
        triggers: [
          ...(await sql`SELECT c.relname, t.tgname, pg_get_triggerdef(t.oid) AS definition
          FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND NOT t.tgisinternal ORDER BY c.relname, t.tgname`),
        ],
      };
      assert.equal(
        schema.tables.find((table) => table.relname === "note_title_counters")?.relrowsecurity,
        true,
      );
      if (scenario === "fresh") freshSchema = schema;
      else
        assert.deepEqual(schema, freshSchema, "migration paths must converge on the same schema");
      console.log(
        `PASS ${scenario}: ${baseline.length} baseline → ${after.length} authentic receipts; schema converges; counter 41 survives bridge twice; CHECK/FK/RLS verified; repeat migrate no-op`,
      );
    } finally {
      await sql.end({ timeout: 5 });
      await admin.unsafe(`DROP DATABASE "${database}"`);
    }
  }
} finally {
  await admin.end({ timeout: 5 });
  rmSync(temporary, { recursive: true, force: true });
}
