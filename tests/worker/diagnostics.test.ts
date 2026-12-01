import assert from "node:assert/strict";
import { test } from "node:test";
import { errorMetadata, reportDiagnostic } from "../../src/telemetry/diagnostics";

void test("database diagnostics retain SQLSTATE and transport codes without message content", () => {
  for (const code of ["08006", "53300", "57014", "23505", "CONNECTION_CLOSED"]) {
    const error = Object.assign(new Error("PRIVATE SQL host and parameters"), { code });
    assert.deepEqual(errorMetadata(error), { errorCategory: "Error", errorCode: code });
    assert.deepEqual(errorMetadata(new Error("PRIVATE query", { cause: error })), {
      errorCategory: "Error",
      errorCauses: [{ category: "Error", code }],
    });
  }
  assert.deepEqual(errorMetadata({ code: "08006: PRIVATE query" }), {});
});

void test("diagnostics redact error messages and reject unsafe correlation fields", () => {
  const calls: unknown[][] = [];
  const cyclicCause = new Error("secret cycle");
  Object.assign(cyclicCause, { cause: cyclicCause });
  const original = console.warn;
  console.warn = (...args: unknown[]) => calls.push(args);
  try {
    reportDiagnostic({
      operation: "summary.export",
      outcome: "retry",
      error: Object.assign(new Error("secret payload"), {
        code: 10405,
        cause: Object.assign(new TypeError("private nested message"), {
          code: "ECONNRESET",
          cause: cyclicCause,
        }),
      }),
      scope: {
        workspaceId: "11111111-1111-4111-8111-111111111111",
        jobId: "workspace?token=secret",
      },
      details: {
        stage: "workflow.generate",
        reason: "transport_error",
        providerRequestId: "123e4567-e89b-12d3-a456-426614174000",
      },
    });
  } finally {
    console.warn = original;
  }

  assert.equal(calls.length, 1);
  const output = JSON.stringify(calls[0]);
  assert.match(output, /ECONNRESET/);
  assert.match(output, /10405/);
  assert.match(output, /123e4567-e89b-12d3-a456-426614174000/);
  assert.match(output, /errorCauses/);
  assert.match(output, /11111111-1111-4111-8111-111111111111/);
  assert.doesNotMatch(output, /secret|workspace\?/);
});

void test("diagnostic reporter is nonthrowing when console reporting fails", () => {
  const original = console.error;
  console.error = () => {
    throw new Error("secret console failure");
  };
  try {
    assert.doesNotThrow(() =>
      reportDiagnostic({
        operation: "summary.export",
        outcome: "failed",
        error: new Error("secret message"),
      }),
    );
  } finally {
    console.error = original;
  }
});

void test("cause traversal has a fixed depth even when causes contain no metadata", () => {
  let reads = 0;
  const makeCause = (): object =>
    Object.defineProperty({}, "cause", {
      get() {
        reads += 1;
        return makeCause();
      },
    });
  const root = Object.defineProperty(new Error("private root"), "cause", {
    get() {
      reads += 1;
      return makeCause();
    },
  });
  const original = console.error;
  console.error = () => undefined;
  try {
    reportDiagnostic({
      operation: "execution.export",
      outcome: "failed",
      error: root,
    });
  } finally {
    console.error = original;
  }
  assert.equal(reads, 4);
});
