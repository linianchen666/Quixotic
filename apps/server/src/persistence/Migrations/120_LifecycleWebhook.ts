import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS lifecycle_webhook_cursor (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      destination_hash TEXT NOT NULL,
      sequence INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS lifecycle_webhook_deliveries (
      sequence INTEGER PRIMARY KEY,
      body TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS lifecycle_webhook_due ON lifecycle_webhook_deliveries (next_attempt_at, sequence)
  `;
});
