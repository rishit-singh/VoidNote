/// <reference lib="dom" />

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";

import { QueryObserver } from "@tanstack/react-query";

import { researchPollingInterval, researchPollingPolicy } from "../../src/config/research-polling";
import { researchRunDetailSchema, researchRunListItem } from "../../src/contracts/research/runs";
import type { ResearchRunDetail } from "../../src/contracts/research/runs";
import { configureQueryIdentity, getQueryRuntime } from "../../src/lib/query-runtime";
import {
  cancelResearchRun,
  researchRunQueryOptions,
  researchRunStatusQueryOptions,
} from "../../src/queries/research-runs";

function fixture() {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
  let identity = { userId: randomUUID(), workspaceId: randomUUID(), epoch: 1 };
  configureQueryIdentity(() => identity);
  const runtime = getQueryRuntime();
  runtime.queryClient.setDefaultOptions({ queries: { retry: false } });
  const run = researchRunDetailSchema.parse({
    id: randomUUID(),
    workspaceId: identity.workspaceId,
    noteId: null,
    personId: null,
    question: "Which claims have evidence?",
    status: "running",
    stage: "analyzing",
    quality: "partial",
    report: {
      version: "research-report-v1",
      answer: "The last saved evidence.",
      quality: "partial",
      findings: [],
      gaps: ["One question remains."],
    },
    findings: [],
    gaps: [],
    error: null,
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
  });
  const options = researchRunQueryOptions(run.workspaceId, run.id);
  runtime.queryClient.setQueryData<ResearchRunDetail>(options.queryKey, run);

  return {
    runtime,
    run,
    options,
    switchAccount() {
      identity = { userId: randomUUID(), workspaceId: randomUUID(), epoch: 2 };
      return getQueryRuntime();
    },
    restore() {
      runtime.queryClient.clear();
      getQueryRuntime().queryClient.clear();
      configureQueryIdentity(() => null);
      globalThis.fetch = originalFetch;
      if (descriptor) {
        Object.defineProperty(globalThis, "window", descriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
    },
  };
}

const response = (data: unknown) =>
  new Response(JSON.stringify({ result: { data } }), {
    headers: { "content-type": "application/json" },
  });

const requestUrl = (input: string | URL | Request) =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

void it("backs off unchanged queued runs, polls running work, and stops all terminal states", () => {
  const now = Date.parse("2026-11-30T00:01:00.000Z");
  const updatedAt = new Date(now).toISOString();
  assert.equal(researchPollingInterval([{ status: "queued", updatedAt }], now), 5_000);
  assert.equal(researchPollingInterval([{ status: "queued", updatedAt }], now + 30_000), 10_000);
  assert.equal(researchPollingInterval([{ status: "queued", updatedAt }], now + 60_000), 20_000);
  assert.equal(
    researchPollingInterval([{ status: "queued", updatedAt }], now + 120_000),
    researchPollingPolicy.queuedMaxIntervalMs,
  );
  assert.equal(
    researchPollingInterval(
      [
        { status: "queued", updatedAt },
        { status: "running", updatedAt },
      ],
      now + 120_000,
    ),
    5_000,
  );
  for (const status of ["completed", "cancelled", "failed"] as const) {
    assert.equal(researchPollingInterval([{ status, updatedAt }], now), false);
  }
});

void it("unchanged compact status avoids detail reads; terminal refresh failure keeps the saved report", async () => {
  const f = fixture();
  const completed = {
    ...f.run,
    status: "completed" as const,
    stage: "finished" as const,
    updatedAt: "2026-11-30T00:01:00.000Z",
  };
  let current = f.run;
  let detailReads = 0;
  let failDetail = true;
  globalThis.fetch = (url) => {
    const path = requestUrl(url);
    if (path.includes("researchRuns.status")) {
      return Promise.resolve(response(researchRunListItem(current)));
    }
    assert.ok(path.includes("researchRuns.get"));
    detailReads++;
    if (failDetail) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            error: {
              message: "Read unavailable",
              code: -32603,
              data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 503 },
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(response(completed));
  };
  const observer = new QueryObserver(f.runtime.queryClient, f.options);
  let refreshed!: () => void;
  const refreshFailed = new Promise<void>((resolve) => {
    refreshed = resolve;
  });
  const unsubscribe = observer.subscribe((result) => {
    if (result.isError && !result.isFetching) refreshed();
  });
  try {
    const statusOptions = researchRunStatusQueryOptions(f.run.workspaceId, f.run.id, f.run);
    await f.runtime.queryClient.fetchQuery(statusOptions);
    assert.equal(detailReads, 0);
    current = completed;
    await f.runtime.queryClient.fetchQuery({ ...statusOptions, staleTime: 0 });
    await refreshFailed;
    assert.equal(detailReads, 1);
    assert.deepEqual(observer.getCurrentResult().data, f.run);
    assert.equal(observer.getCurrentResult().data?.report?.answer, "The last saved evidence.");
    const status = f.runtime.queryClient.getQueryData(statusOptions.queryKey);
    assert.equal(status?.status, "completed");
    assert.equal("report" in status, false);
    assert.equal(researchPollingInterval([status]), false);
    failDetail = false;
    await observer.refetch();
    assert.equal(observer.getCurrentResult().data?.status, "completed");
    assert.equal(observer.getCurrentResult().error, null);
  } finally {
    unsubscribe();
    f.restore();
  }
});

void it("cancels the exact run and preserves a newer completion over a delayed cancellation receipt", async () => {
  const f = fixture();
  let accept!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    accept = resolve;
  });
  let requested!: () => void;
  const sent = new Promise<void>((resolve) => {
    requested = resolve;
  });
  globalThis.fetch = async (url, options) => {
    assert.ok(requestUrl(url).includes("researchRuns.cancel"));
    assert.ok(typeof options?.body === "string");
    assert.deepEqual(JSON.parse(options.body), {
      workspaceId: f.run.workspaceId,
      runId: f.run.id,
    });
    requested();
    return pending;
  };
  try {
    const cancellation = cancelResearchRun(f.run.workspaceId, f.run.id);
    await sent;
    const completed = {
      ...f.run,
      status: "completed" as const,
      stage: "finished" as const,
      updatedAt: "2026-11-30T00:02:00.000Z",
    };
    f.runtime.queryClient.setQueryData<ResearchRunDetail>(f.options.queryKey, completed);
    const statusOptions = researchRunStatusQueryOptions(f.run.workspaceId, f.run.id, completed);
    accept(
      response({
        ...f.run,
        status: "cancelled",
        stage: "finished",
        updatedAt: "2026-11-30T00:01:00.000Z",
      }),
    );
    await cancellation;
    assert.deepEqual(f.runtime.queryClient.getQueryData(f.options.queryKey), completed);
    assert.equal(f.runtime.queryClient.getQueryData(statusOptions.queryKey)?.status, "completed");
  } finally {
    f.restore();
  }
});

void it("unchanged status polls do not restart a slow revision refresh", async () => {
  const f = fixture();
  const newer = { ...f.run, stage: "publishing" as const, updatedAt: "2026-11-30T00:01:00.000Z" };
  let release!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let completed!: () => void;
  const readCompleted = new Promise<void>((resolve) => {
    completed = resolve;
  });
  let detailReads = 0;
  const request: { signal?: AbortSignal | null } = {};
  globalThis.fetch = (url, options) => {
    if (requestUrl(url).includes("researchRuns.status")) {
      return Promise.resolve(response(researchRunListItem(newer)));
    }
    detailReads++;
    request.signal = options?.signal ?? null;
    started();
    return pending;
  };
  const observer = new QueryObserver(f.runtime.queryClient, f.options);
  const unsubscribe = observer.subscribe((result) => {
    if (result.data?.updatedAt === newer.updatedAt) completed();
  });
  try {
    const options = researchRunStatusQueryOptions(f.run.workspaceId, f.run.id, f.run);
    await f.runtime.queryClient.fetchQuery(options);
    await readStarted;
    await f.runtime.queryClient.fetchQuery({ ...options, staleTime: 0 });
    assert.equal(detailReads, 1);
    assert.equal(request.signal?.aborted, false);
    release(response(newer));
    await readCompleted;
    assert.equal(observer.getCurrentResult().data?.stage, "publishing");
  } finally {
    unsubscribe();
    f.restore();
  }
});

void it("late status reads and cancellation receipts cannot populate a new account cache", async () => {
  const f = fixture();
  const releases: ((value: Response) => void)[] = [];
  let started!: () => void;
  const bothStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  globalThis.fetch = () =>
    new Promise<Response>((resolve) => {
      releases.push(resolve);
      if (releases.length === 2) started();
    });
  try {
    const status = f.runtime.queryClient
      .fetchQuery(researchRunStatusQueryOptions(f.run.workspaceId, f.run.id, f.run))
      .catch(() => null);
    const cancellation = cancelResearchRun(f.run.workspaceId, f.run.id);
    await bothStarted;
    const next = f.switchAccount();
    for (const release of releases) {
      release(
        response({
          ...f.run,
          status: "completed",
          stage: "finished",
          updatedAt: "2026-11-30T00:02:00.000Z",
        }),
      );
    }
    await Promise.all([status, cancellation]);
    assert.equal(next.queryClient.getQueryCache().getAll().length, 0);
    assert.equal(f.runtime.queryClient.getQueryCache().getAll().length, 0);
    await assert.rejects(
      cancelResearchRun(f.run.workspaceId, f.run.id),
      /previous workspace session/,
    );
  } finally {
    f.restore();
  }
});
