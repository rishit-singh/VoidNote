import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

import postgres from "postgres";
import { z } from "zod";

const stagingProjectRef = "csmrsgywdosnrcfmnmuj";
const minimumResearchSearchUnits = 7;
const localDatabaseUrl = "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const targetSchema = z.enum(["local", "staging"]);
const nonEmptyLineSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\r\n]/.test(value));
const manifestSchema = z.object({
  version: z.literal(1),
  workspaceId: z.uuid(),
  model: nonEmptyLineSchema,
  researchSearchUnitBound: z.number().int().min(minimumResearchSearchUnits).safe(),
  researchDiscoveryEnabled: z.boolean().default(false),
});

type Target = z.infer<typeof targetSchema>;
type Manifest = z.infer<typeof manifestSchema>;

export function parseAdminArguments(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      target: { type: "string" },
      workspace: { type: "string" },
      manifest: { type: "string" },
    },
  });
  if (positionals.length !== 1 || !["status", "configure"].includes(positionals[0]!)) {
    throw new Error(
      "Usage: bun scripts/admin.ts <status|configure> --target <local|staging> --workspace <uuid> [--manifest <file>] (status: historical audit; configure: print environment only)",
    );
  }
  if (!values.target || !values.workspace) {
    throw new Error("--target and --workspace are required.");
  }
  const target = targetSchema.parse(values.target);
  const workspaceId = z.uuid().parse(values.workspace);
  if (positionals[0] === "configure" && !values.manifest) {
    throw new Error("configure requires --manifest with the selected model and feature settings.");
  }
  return {
    command: positionals[0] as "status" | "configure",
    target,
    workspaceId,
    manifestPath: values.manifest,
  };
}

export function validateStagingDatabaseUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("STAGING_DATABASE_URL must be a valid PostgreSQL URL.");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres") {
    throw new Error(
      "Staging database URL must use the PostgreSQL protocol and /postgres database.",
    );
  }
  const directHost = `db.${stagingProjectRef}.supabase.co`;
  const poolerHost = "aws-2-us-east-1.pooler.supabase.com";
  const validDirect = url.hostname === directHost && url.port === "5432";
  const validPooler =
    url.hostname === poolerHost &&
    url.port === "5432" &&
    decodeURIComponent(url.username) === `postgres.${stagingProjectRef}`;
  if (!validDirect && !validPooler) {
    throw new Error(
      `Staging database must use the configured project's direct host or verified session pooler (${stagingProjectRef}); refusing target.`,
    );
  }
  return value;
}

function databaseUrl(target: Target) {
  if (target === "local") return localDatabaseUrl;
  const value = process.env.STAGING_DATABASE_URL;
  if (!value)
    throw new Error(
      "Set STAGING_DATABASE_URL in the environment; do not pass credentials as arguments.",
    );
  return validateStagingDatabaseUrl(value);
}

export function validateManifest(input: unknown, workspaceId: string): Manifest {
  const manifest = manifestSchema.parse(input);
  if (manifest.workspaceId !== workspaceId) {
    throw new Error("Manifest workspaceId must exactly match --workspace.");
  }
  return manifest;
}

async function loadManifest(path: string, workspaceId: string): Promise<Manifest> {
  return validateManifest(JSON.parse(await readFile(path, "utf8")), workspaceId);
}

async function status(client: ReturnType<typeof postgres>, workspaceId: string) {
  const workspaces = await client`
    select id, name from workspaces where id = ${workspaceId}
  `;
  if (!workspaces.length) throw new Error(`Workspace ${workspaceId} does not exist.`);
  const [rates, inference, services] = await Promise.all([
    client`select id, provider, model, currency, input_micro_usd_per_million_tokens, output_micro_usd_per_million_tokens, created_at
      from inference_rates order by created_at, id`,
    client`select id, rate_version_id, limit_micro_usd, reserved_micro_usd, settled_micro_usd, approved_at, revoked_at
      from inference_budgets where workspace_id = ${workspaceId} order by id`,
    client`select provider, id, limit_units, reserved_units, settled_units, approved_at, revoked_at
      from service_budgets where workspace_id = ${workspaceId} order by provider, id`,
  ]);
  console.log(
    JSON.stringify(
      {
        workspace: workspaces[0],
        historicalAudit: {
          description: "Legacy records only; these allowances and rates no longer gate admission.",
          rates,
          inferenceAllowances: inference,
          serviceAllowances: services,
        },
      },
      null,
      2,
    ),
  );
}

function printEnvironment(manifest: Manifest) {
  console.log(`
Non-secret Worker configuration (review before enabling):
ASSISTANT_ENABLED=true
ASSISTANT_MODEL=${manifest.model}
RESEARCH_ENABLED=true
RESEARCH_MODEL=${manifest.model}
RESEARCH_DISCOVERY_ENABLED=${manifest.researchDiscoveryEnabled}
RESEARCH_SEARCH_UNIT_BOUND=${manifest.researchSearchUnitBound}
`);
}

async function main() {
  const options = parseAdminArguments(process.argv.slice(2));
  const client = postgres(databaseUrl(options.target), { max: 1, onnotice: () => {} });
  try {
    const [workspace] = await client`select id from workspaces where id = ${options.workspaceId}`;
    if (!workspace)
      throw new Error(
        `Workspace ${options.workspaceId} does not exist in the ${options.target} database.`,
      );
    if (options.command === "status") {
      await status(client, options.workspaceId);
      console.log(
        `\nDatabase records inspected only; Worker environment readiness was not checked. Provider keys are not read or printed.`,
      );
    } else {
      const manifest = await loadManifest(options.manifestPath!, options.workspaceId);
      printEnvironment(manifest);
      console.log("\nConfiguration printed only; database records were not changed.");
    }
  } finally {
    await client.end({ timeout: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Admin command failed.");
    process.exitCode = 1;
  }
}
