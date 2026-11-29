import { execFileSync, spawnSync } from "node:child_process";
import { z } from "zod";

// Resolve existing staging credentials in memory; never print or write key values.
// The invoked harness independently fences its host, workspace and authenticated user.
const project = "csmrsgywdosnrcfmnmuj";
const output = execFileSync(
  "bun",
  [
    "x",
    "--no-install",
    "supabase",
    "projects",
    "api-keys",
    `--remote=${project}`,
    "--reveal",
    "--output",
    "json",
  ],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
const keys = z.array(z.object({ name: z.string(), api_key: z.string() })).parse(JSON.parse(output));
const service = keys.find((key) => key.name === "service_role")?.api_key;
const publishable = keys.find((key) => key.name === "anon")?.api_key;
if (!service || !publishable) throw new Error("Required staging auth keys are unavailable.");

const child = spawnSync(
  "bun",
  [
    "scripts/check-staging-research.ts",
    "--url",
    "https://voidnote-staging.rsrishitsingh.workers.dev",
    "--workspace",
    "094563d2-f5ad-4a0f-ad8e-c9a9a5d4f533",
    "--user",
    "3763da7d-2751-4a87-a854-90711bc73a84",
    ...process.argv.slice(2),
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      STAGING_SUPABASE_URL: `https://${project}.supabase.co`,
      STAGING_SUPABASE_SERVICE_ROLE_KEY: service,
      STAGING_SUPABASE_PUBLISHABLE_KEY: publishable,
    },
  },
);
if (child.error) throw new Error("Could not start staging acceptance.");
process.exit(child.status ?? 1);
