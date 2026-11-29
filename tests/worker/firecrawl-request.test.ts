import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";

void test("Firecrawl requests reach the network in workerd and never follow credential redirects", async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { scrape } from "./src/ai/research/firecrawl/scrape";
        import { searchResearchCandidates } from "./src/ai/research/runs/discovery";
        import { researchPolicySchema } from "./src/config/research";
        export default { async fetch(request) {
          const path = new URL(request.url).pathname;
          const signal = AbortSignal.timeout(5000);
          if (path === "/unsupported") {
            try {
              await fetch("https://api.firecrawl.dev/v2/scrape", { redirect: "error" });
              return Response.json({ error: null });
            } catch (error) {
              return Response.json({ error: error.name });
            }
          }
          if (path === "/scrape") {
            const result = await scrape({
              url: "https://example.org/launch", apiKey: "fixture-key", signal,
              timeoutMs: 5000, maxResponseBytes: 16384, maxSourceBytes: 8192,
            });
            return Response.json({ ok: result.ok });
          }
          try {
            await searchResearchCandidates({
              query: "launch", apiKey: "fixture-key", signal,
              policy: researchPolicySchema.parse({
                version: "research-v1", promptVersion: "research-extract-v2",
                provider: "workers-ai", model: "test-model", sourceProvider: "firecrawl",
              }),
            });
            return Response.json({ ok: true });
          } catch {
            return Response.json({ ok: false });
          }
        }};
      `,
      resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    external: ["node:*"],
  });
  let redirect = false;
  let requests = 0;
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: "firecrawl-request-test",
          compatibilityDate: "2026-11-13",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0]!.text } },
          },
        },
        dev: {
          outboundService: {
            type: "fetcher",
            handler(request) {
              requests++;
              assert.equal(new URL(request.url).origin, "https://api.firecrawl.dev");
              assert.equal(request.headers.get("authorization"), "Bearer fixture-key");
              if (redirect) {
                return new Response(null, {
                  status: 302,
                  headers: { location: "https://credential-sink.test/" },
                });
              }
              return Response.json({
                success: true,
                data: request.url.endsWith("/scrape")
                  ? {
                      markdown: "Launch evidence.",
                      metadata: { url: "https://example.org/launch", statusCode: 200 },
                    }
                  : { web: [] },
              });
            },
          },
        },
      },
    ],
  });
  try {
    const unsupported = await mf.dispatchFetch("https://app.test/unsupported");
    assert.deepEqual(await unsupported.json(), { error: "TypeError" });
    assert.equal(requests, 0, "Unsupported redirect mode fails before sending.");
    for (const path of ["/scrape", "/search"]) {
      const response = await mf.dispatchFetch(`https://app.test${path}`);
      assert.deepEqual(await response.json(), { ok: true });
    }
    assert.equal(requests, 2, "Request construction must not fail before network I/O.");
    redirect = true;
    for (const path of ["/scrape", "/search"]) {
      const response = await mf.dispatchFetch(`https://app.test${path}`);
      assert.deepEqual(await response.json(), { ok: false });
    }
    assert.equal(requests, 4, "Redirects must not cause a second request.");
  } finally {
    await mf.dispose();
  }
});
