import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Only opted-in threads have a row. Keep deadlines across service restarts.
  yield* sql`CREATE TABLE IF NOT EXISTS session_watchdog (
    thread_id TEXT PRIMARY KEY NOT NULL,
    run_id TEXT,
    delivered_run_id TEXT,
    attempt INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER,
    dirty INTEGER NOT NULL DEFAULT 1
  )`;
});
