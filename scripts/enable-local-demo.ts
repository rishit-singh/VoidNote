import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { parseEnv } from "node:util";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { z } from "zod";

// Enable the selected models only in the local application environment.
const directory = new URL("../.wrangler/live-demo-2026-11-25/", import.meta.url);
const variablesFile = new URL("../.dev.vars.development", import.meta.url);
const model = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const origin = z.url().parse(process.argv[2]);
assert.equal(new URL(origin).origin, origin);
assert.equal(new URL(origin).protocol, "https:");
const manifestSchema = z.object({
  version: z.literal(1),
  workspaceId: z.uuid(),
});
const client = postgres("postgresql://postgres:postgres@127.0.0.1:54322/postgres", {
  max: 1,
  onnotice: () => {},
});

try {
  await migrate(drizzle(client), { migrationsFolder: "drizzle" });
  const owners = await client<{ workspace_id: string }[]>`
    select m.workspace_id from workspace_memberships m
    join auth.users u on u.id = m.user_id
    where u.email = 'dev@example.com' and m.role = 'owner'
  `;
  assert.equal(owners.length, 1, "Expected one existing dev@example.com workspace.");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const manifestFile = new URL("manifest.json", directory);
  let manifest: z.infer<typeof manifestSchema>;
  try {
    manifest = manifestSchema.parse(JSON.parse(await readFile(manifestFile, "utf8")));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    manifest = manifestSchema.parse({
      version: 1,
      workspaceId: owners[0]!.workspace_id,
    });
    await writeFile(manifestFile, JSON.stringify(manifest, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
  }
  assert.equal(manifest.workspaceId, owners[0]!.workspace_id);

  const source = await readFile(variablesFile, "utf8");
  const variables = parseEnv(source);
  assert.equal(variables.SUPABASE_URL, "http://127.0.0.1:54321");
  const backup = new URL("development-vars.before-demo", directory);
  try {
    await copyFile(variablesFile, backup, 1);
    await chmod(backup, 0o600);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  const selected: Record<string, string> = {
    APP_URL: origin,
    SUMMARY_ENABLED: "true",
    SUMMARY_MODEL: model,
    SUMMARY_REASONING_EFFORT: "low",
    ASSISTANT_ENABLED: "true",
    ASSISTANT_MODEL: model,
    RESEARCH_ENABLED: "true",
    RESEARCH_MODEL: model,
    CONVERSATION_SUMMARY_ENABLED: "true",
    CONVERSATION_SUMMARY_MODEL: model,
  };
  let updated = source;
  for (const [key, value] of Object.entries(selected)) {
    const pattern = new RegExp(`^${key}=.*$`, "m");
    updated = pattern.test(updated)
      ? updated.replace(pattern, `${key}=${value}`)
      : `${updated.trimEnd()}\n${key}=${value}\n`;
  }
  await writeFile(variablesFile, updated, { mode: 0o600 });
  await chmod(variablesFile, 0o600);
  console.log(
    "Local migrations applied; demo models and features enabled; existing data retained.",
  );
  console.log(`App origin: ${origin}. Restart local Supabase Auth and the development Worker.`);
} finally {
  await client.end({ timeout: 5 });
}
