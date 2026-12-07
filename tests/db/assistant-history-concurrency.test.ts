import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, it } from "node:test";

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { createAssistantRepository } from "../../src/db/assistant";
import { assistantMessages, assistantTurns } from "../../src/db/assistant-schema";
import * as schema from "../../src/db/schema";
import { db, setupDatabase, sql, teardownDatabase, workspace } from "./fixture";

before(setupDatabase);
after(teardownDatabase);

const assistant = createAssistantRepository(db);
const policy = { version: 1, model: "test-only", maxSteps: 1 };

void it("bounds history round trips and page coverage independently of the requested page size", async () => {
  const owner = await workspace();
  const thread = await assistant.openThread(owner.principal, owner.workspaceId, randomUUID(), null);
  const turns = Array.from({ length: 51 }, () => randomUUID());

  await db.insert(assistantTurns).values(
    turns.map((id) => ({
      workspaceId: owner.workspaceId,
      actorId: owner.principal.id,
      threadId: thread.id,
      id,
      status: "succeeded" as const,
      text: "Question",
      policy,
      fingerprint: id,
    })),
  );
  await db.insert(assistantMessages).values(
    turns.flatMap((turnId, index) =>
      (["user", "assistant"] as const).map((role, offset) => ({
        workspaceId: owner.workspaceId,
        threadId: thread.id,
        turnId,
        id: randomUUID(),
        role,
        text: `${index}:${role}`,
        sequence: index * 2 + offset + 1,
      })),
    ),
  );

  let statements = 0;
  const reader = createAssistantRepository(
    drizzle(sql, {
      schema,
      logger: {
        logQuery() {
          statements += 1;
        },
      },
    }),
  );
  const counts: number[] = [];

  for (const limit of [1, 30, 50]) {
    statements = 0;
    const page = await reader.history(
      owner.principal,
      owner.workspaceId,
      thread.id,
      undefined,
      limit,
      turns[0],
    );

    counts.push(statements);
    assert.equal(page.messages.length, limit);
    assert.equal(page.latestAcceptanceSequence, 101);
    assert.equal(page.latestTurn?.id, turns.at(-1));
    assert.equal(page.latestRejectedAdmissionId, undefined);
    assert.ok(page.nextCursor);
    assert.equal(page.messages.at(-1)?.text, "50:assistant");
    assert.ok(statements <= 6, "history must not grow independent metadata/replay round trips");
  }

  assert.equal(new Set(counts).size, 1);
});

void it("history and context return one committed snapshot while the actual reply publisher holds its thread", async () => {
  const owner = await workspace();
  const thread = await assistant.openThread(owner.principal, owner.workspaceId, randomUUID(), null);
  const turn = await assistant.requestTurn(
    owner.principal,
    owner.workspaceId,
    thread.id,
    randomUUID(),
    "Question",
    policy,
  );

  await assistant.beginTurn(owner.workspaceId, turn.id);
  const baseline = await assistant.history(owner.principal, owner.workspaceId, thread.id);
  const writerSql = postgres(process.env.TEST_DATABASE_URL!, { max: 1, prepare: false });
  const readerSql = postgres(process.env.TEST_DATABASE_URL!, { max: 1, prepare: false });
  const writer = createAssistantRepository(drizzle(writerSql, { schema }));
  const reader = createAssistantRepository(drizzle(readerSql, { schema }));
  const gate = await sql.reserve();
  let publishing: Promise<unknown> | undefined;

  try {
    // Safety timeout only: correctness is completion before releasing the writer.
    await readerSql`set statement_timeout = '5s'`;
    await writerSql`set statement_timeout = '10s'`;
    await sql`create function test_hold_ask_publication() returns trigger language plpgsql as $$
      begin
        perform pg_advisory_xact_lock(72003, 1);
        return new;
      end
    $$`;
    await sql`create trigger test_hold_ask_publication after update on assistant_threads
      for each row execute function test_hold_ask_publication()`;
    await gate`begin`;
    await gate`select pg_advisory_xact_lock(72003, 1)`;
    const [holder] = await gate<{ pid: number }[]>`select pg_backend_pid() as pid`;
    const [backend] = await writerSql<{ pid: number }[]>`select pg_backend_pid() as pid`;
    const result = writer.completeTurn(owner.workspaceId, turn.id, {
      text: "Committed reply",
      tools: [],
      sources: [],
    });

    publishing = Promise.allSettled([result]);
    const deadline = Date.now() + 5_000;

    for (;;) {
      const [state] = await sql<{ blocked: boolean }[]>`
        select ${holder!.pid}::int = any(pg_blocking_pids(${backend!.pid}::int)) as blocked`;

      if (state?.blocked) {
        break;
      }
      assert.ok(Date.now() < deadline, "reply publication did not reach the transaction barrier");
    }

    // Message insert + turn terminal update have happened, but none is committed.
    // The old thread SHARE lock would block here and hit the cleanup timeout.
    const during = await reader.history(owner.principal, owner.workspaceId, thread.id);
    const context = await reader.contextHistory(owner.workspaceId, thread.id);

    assert.deepEqual(during, baseline);
    assert.deepEqual(context, baseline.messages);
    assert.equal(during.activeTurn?.status, "running");
    assert.equal(during.latestTurn?.status, "running");
    await gate`commit`;
    await result;

    const committed = await reader.history(owner.principal, owner.workspaceId, thread.id);

    assert.equal(committed.activeTurn, null);
    assert.equal(committed.latestTurn?.status, "succeeded");
    assert.deepEqual(
      committed.messages.map((message) => message.text),
      ["Question", "Committed reply"],
    );
  } finally {
    await gate`rollback`;
    gate.release();
    await publishing;
    await sql`drop trigger if exists test_hold_ask_publication on assistant_threads`;
    await sql`drop function if exists test_hold_ask_publication()`;
    await Promise.all([writerSql.end({ timeout: 5 }), readerSql.end({ timeout: 5 })]);
  }
});
