import { defineConfig, devices } from "@playwright/test";

const previewPort = Number(process.env.PLAYWRIGHT_PORT ?? 8788);
if (!Number.isInteger(previewPort) || previewPort < 1024 || previewPort > 65535) {
  throw new Error("PLAYWRIGHT_PORT must be an integer between 1024 and 65535.");
}
const baseURL = `http://127.0.0.1:${previewPort}`;
const previewEnvironment = process.env.PLAYWRIGHT_WORKER_ENV ?? "production";
if (!["production", "staging"].includes(previewEnvironment)) {
  throw new Error("PLAYWRIGHT_WORKER_ENV must be production or staging.");
}
const previewDatabase =
  process.env.TEST_DATABASE_URL ??
  "postgresql://voidnote_test:voidnote_test@127.0.0.1:55432/voidnote_test";
const database = new URL(previewDatabase);
if (
  !["127.0.0.1", "localhost"].includes(database.hostname) ||
  !/(?:^|_)test(?:_|$)/.test(database.pathname.slice(1))
) {
  throw new Error("The browser preview requires a loopback TEST_DATABASE_URL with a test name.");
}

export default defineConfig({
  testDir: "./tests/e2e",
  tsconfig: "./tests/e2e/tsconfig.json",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: process.env.CI ? 1 : 2,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    serviceWorkers: "block",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    {
      name: "webkit",
      testMatch: ["upload-compatibility.spec.ts", "shell.spec.ts"],
      use: { ...devices["Desktop Safari"] },
    },
  ],
  webServer: {
    // Build the selected environment first. An explicit env file prevents loading
    // a developer's .dev.vars; overrides below isolate both previews from providers.
    command: `bun x wrangler dev --config wrangler.jsonc --env ${previewEnvironment} --env-file tests/e2e/preview.env --local --ip 127.0.0.1 --port ${previewPort}`,
    url: baseURL,
    // A dev server on this port must never stand in for the Worker preview.
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    env: {
      NEXT_TELEMETRY_DISABLED: "1",
      WRANGLER_SEND_METRICS: "false",
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: previewDatabase,
      APP_URL: baseURL,
      SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_PUBLISHABLE_KEY: "",
      RECORDING_CAPABILITY_SECRET: "",
      PYANNOTE_API_KEY: "",
      FIRECRAWL_API_KEY: "",
      LOGFIRE_TOKEN: "",
      SUMMARY_ENABLED: "false",
      SUMMARY_AUTO_ENABLED: "false",
      ASSISTANT_ENABLED: "false",
      ASSISTANT_NATIVE_ACCEPTANCE: "false",
      RESEARCH_ENABLED: "false",
      RESEARCH_AUTO_ENABLED: "false",
      RESEARCH_AGENT_ENABLED: "false",
      RESEARCH_DISCOVERY_ENABLED: "false",
      COMPOSIO_ENABLED: "false",
      CONVERSATION_SUMMARY_ENABLED: "false",
    },
  },
});
