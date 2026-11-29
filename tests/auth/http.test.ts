import assert from "node:assert/strict";
import { before, test } from "node:test";

import { build } from "esbuild";

type AuthModule = typeof import("../../src/auth/http") & typeof import("../../src/auth/config");

let auth: AuthModule;

before(async () => {
  const result = await build({
    stdin: {
      contents: `
        export { authFailure } from "./src/auth/http";
        export { AuthError } from "./src/auth/config";
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: "node",
    format: "esm",
    conditions: ["react-server"],
    write: false,
  });
  auth = (await import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0]!.text).toString("base64")}`
  )) as AuthModule;
});

void test("unexpected auth failures report safe metadata once and return a private generic 503", async (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => logs.push(args));
  const failure = new TypeError("private-user-content SECRET-TOKEN", {
    cause: new Error("provider response SECRET-PAYLOAD"),
  });

  const response = auth.authFailure(failure);
  assert.equal(response.status, 503);
  assert.match(response.headers.get("cache-control") ?? "", /private, no-store/);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const body: unknown = await response.json();
  assert.deepEqual(body, {
    error: "auth_unavailable",
    message: "Sign-in is temporarily unavailable. Try again.",
  });
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0], [
    "[voidnote:diagnostic]",
    {
      diagnostic: true,
      operation: "auth.http",
      outcome: "failed",
      errorCategory: "TypeError",
      errorCauses: [{ category: "Error" }],
      stage: "request",
      reason: "unexpected_failure",
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify([logs, body]),
    /SECRET|private-user-content|provider response/,
  );
});

void test("classified auth failures retain their response without duplicate unexpected-error reporting", async (t) => {
  const logs: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => logs.push(args));
  const response = auth.authFailure(
    new auth.AuthError("unauthorized", "Sign in to continue.", 401),
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    error: "unauthorized",
    message: "Sign in to continue.",
  });
  assert.equal(logs.length, 0);
});
