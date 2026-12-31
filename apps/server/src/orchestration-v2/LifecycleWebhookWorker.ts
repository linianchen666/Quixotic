// @effect-diagnostics-next-line nodeBuiltinImport:off -- Sign the exact bytes sent to the receiver.
import * as NodeCrypto from "node:crypto";
import {
  LifecycleWebhookPayload,
  type LifecycleWebhookSettings,
  type OrchestrationLifecycleEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LifecycleWebhookConfig from "./LifecycleWebhookConfig.ts";
import * as SessionLifecycleEvents from "./SessionLifecycleEvents.ts";

const payloadJson = Schema.fromJsonString(LifecycleWebhookPayload);
const encode = Schema.encodeEffect(payloadJson);
const decode = Schema.decodeOption(payloadJson);
const MAX_ATTEMPTS = 12;

interface Delivery {
  readonly sequence: number;
  readonly body: string;
  readonly attempts: number;
  readonly nextAttemptAt: number;
}

const matches = (settings: LifecycleWebhookSettings, event: OrchestrationLifecycleEvent) =>
  (settings.includeSubagentChildren || !event.isSubagentChild) &&
  (!settings.statuses?.length || settings.statuses.includes(event.status)) &&
  (!settings.projectIds?.length || settings.projectIds.includes(event.projectId));

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const settings = yield* ServerSettings.ServerSettingsService;
    const config = yield* LifecycleWebhookConfig.LifecycleWebhookConfig;
    const events = yield* SessionLifecycleEvents.SessionLifecycleEvents;

    const reset = sql.withTransaction(
      sql`DELETE FROM lifecycle_webhook_deliveries`.pipe(
        Effect.andThen(sql`DELETE FROM lifecycle_webhook_cursor`),
      ),
    );

    const post = Effect.fn("LifecycleWebhookWorker.post")(
      function* (url: string, row: Delivery) {
        const payload = decode(row.body);
        if (Option.isNone(payload) || payload.value.event.sequence !== row.sequence) {
          yield* Effect.logWarning("Discarding invalid lifecycle webhook", {
            sequence: row.sequence,
          });
          return true;
        }
        const { event } = payload.value;
        const { settings: current, secret } = yield* config.getDelivery;
        if (!current.enabled || current.url !== url || !matches(current, event)) return true;
        if (!secret?.byteLength) return false;

        const signature = NodeCrypto.createHmac("sha256", secret).update(row.body).digest("hex");
        return yield* client
          .post(url, {
            body: HttpBody.text(row.body, "application/json"),
            headers: {
              "Idempotency-Key": `${event.environmentId}:${row.sequence}`,
              "X-Quixotic-Sequence": String(row.sequence),
              "X-Quixotic-Signature": `sha256=${signature}`,
            },
          })
          .pipe(
            Effect.map(({ status }) => status >= 200 && status < 300),
            Effect.scoped,
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
            Effect.provideService(HttpClient.TracerPropagationEnabled, false),
            Effect.timeout("10 seconds"),
          );
      },
      // A request or failure span can include the receiver's URL and signature.
      Effect.withTracerEnabled(false),
      Effect.orElseSucceed(() => false),
    );

    const deliver = Effect.fn("LifecycleWebhookWorker.deliver")(function* (
      url: string,
      wake: Queue.Queue<void>,
    ) {
      const [row] = yield* sql<Delivery>`
        SELECT sequence, body, attempts, next_attempt_at AS nextAttemptAt
        FROM lifecycle_webhook_deliveries ORDER BY next_attempt_at, sequence LIMIT 1
      `;
      if (!row) return yield* Queue.take(wake);
      const wait = row.nextAttemptAt - (yield* Clock.currentTimeMillis);
      if (wait > 0) return yield* Queue.take(wake).pipe(Effect.timeoutOption(wait), Effect.asVoid);

      const accepted = yield* post(url, row);
      const attempts = row.attempts + 1;
      if (!accepted && attempts < MAX_ATTEMPTS) {
        const delay = Math.min(1_000 * 2 ** row.attempts, 300_000);
        const retryAt = (yield* Clock.currentTimeMillis) + delay;
        yield* sql`
          UPDATE lifecycle_webhook_deliveries SET attempts = ${attempts}, next_attempt_at = ${retryAt}
          WHERE sequence = ${row.sequence}
        `;
        return;
      }
      if (!accepted) {
        yield* Effect.logWarning("Lifecycle webhook retries exhausted", { sequence: row.sequence });
      }
      yield* sql`DELETE FROM lifecycle_webhook_deliveries WHERE sequence = ${row.sequence}`;
    });

    const run = Effect.fn("LifecycleWebhookWorker.run")(function* (
      active: LifecycleWebhookSettings,
    ) {
      const destination = NodeCrypto.createHash("sha256").update(active.url).digest("hex");
      const [cursor] = yield* sql<{ readonly destination: string; readonly sequence: number }>`
        SELECT destination_hash AS destination, sequence FROM lifecycle_webhook_cursor
      `;
      const resume = cursor?.destination === destination && active.enabled;
      if (cursor && !resume) yield* reset;
      if (!active.enabled) return;
      const wake = yield* Queue.dropping<void>(1);

      const listen = (afterSequence?: number) =>
        events
          .subscribe({
            ...(afterSequence === undefined ? {} : { afterSequence }),
            includeSubagentChildren: true,
          })
          .pipe(
            Stream.runForEach((item) =>
              Effect.gen(function* () {
                if (item.kind === "ready") {
                  // On reconnect the ready watermark precedes replay, so it cannot acknowledge it.
                  if (afterSequence === undefined) {
                    yield* sql`
                      INSERT OR REPLACE INTO lifecycle_webhook_cursor (singleton, destination_hash, sequence)
                      VALUES (1, ${destination}, ${item.sequence})
                    `;
                  }
                  return;
                }
                const body = matches(active, item.event)
                  ? yield* encode({ type: "orchestration.lifecycle", event: item.event })
                  : null;
                const now = yield* Clock.currentTimeMillis;
                const queued = yield* sql.withTransaction(
                  Effect.gen(function* () {
                    const changed = yield* sql`
                      UPDATE lifecycle_webhook_cursor SET sequence = ${item.sequence}
                      WHERE sequence < ${item.sequence} RETURNING sequence
                    `;
                    if (!changed.length || body === null) return false;
                    yield* sql`
                      INSERT INTO lifecycle_webhook_deliveries (sequence, body, next_attempt_at)
                      VALUES (${item.sequence}, ${body}, ${now})
                    `;
                    return true;
                  }),
                );
                if (queued) yield* Queue.offer(wake, undefined);
              }),
            ),
          );

      const capture = listen(resume ? cursor.sequence : undefined).pipe(
        Effect.catchTags({
          OrchestrationV2LifecycleEventsError: Effect.fn("LifecycleWebhookWorker.resetCursor")(
            function* (error) {
              if (error.reason === "stream_failed") return yield* error;
              yield* Effect.logWarning("Lifecycle webhook cursor reset", { reason: error.reason });
              if (error.reason === "cursor_ahead") yield* reset;
              yield* listen();
            },
          ),
        }),
      );
      yield* Effect.all([capture, deliver(active.url, wake).pipe(Effect.forever)], {
        concurrency: "unbounded",
      });
    });

    const changes = Stream.unwrap(
      Effect.gen(function* () {
        const updates = yield* settings.subscribeChanges;
        return Stream.concat(Stream.fromEffect(settings.getSettings), updates);
      }),
    );
    yield* forkParked(
      changes.pipe(
        Stream.map((value) => value.lifecycleWebhook),
        Stream.changes,
        Stream.switchMap((active) => Stream.fromEffect(run(active))),
        Stream.runDrain,
        Effect.tapError(() => Effect.logWarning("Restarting lifecycle webhook worker")),
        Effect.retry(Schedule.spaced("5 seconds")),
      ),
    );
  }),
);
