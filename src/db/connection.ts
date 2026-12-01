import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { enrichOperation, traceOperation } from "../telemetry/operations";
import type { Database } from "./repository";
import * as schema from "./schema";

/** Both HTTP requests and durable steps own a short-lived client. Hyperdrive
 * owns the origin pool; a client must never cross a Workflow wait.
 */
export function withDatabaseConnection<T>(
  connectionString: string,
  work: (db: Database) => Promise<T>,
): Promise<T> {
  return traceOperation("database.operation", async () => {
    const startedAt = performance.now();
    let queryCount = 0;
    let firstDispatchMs: number | undefined;

    const client = postgres(connectionString, {
      max: 1,
      fetch_types: false,
      // Required by Hyperdrive's Postgres.js transaction-pooling protocol.
      prepare: true,
      connect_timeout: 10,
      idle_timeout: 20,
      // Never retain statement text, parameters, connection addresses or credentials.
      debug: () => {
        queryCount++;
        firstDispatchMs ??= performance.now() - startedAt;
      },
    });

    try {
      return await work(drizzle(client, { schema }));
    } finally {
      enrichOperation({
        "voidnote.db.query_count": queryCount,
        "voidnote.db.work_ms": performance.now() - startedAt,
        // Includes caller preparation and connection establishment, not SQL duration.
        "voidnote.db.first_dispatch_ms": firstDispatchMs,
      });
      await traceOperation("database.close", () => client.end({ timeout: 5 }));
    }
  });
}
