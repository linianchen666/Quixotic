// @effect-diagnostics-next-line nodeBuiltinImport:off -- Verify the receiver's HMAC against the wire bytes.
import * as NodeCrypto from "node:crypto";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  type LifecycleWebhookSettings,
  type OrchestrationLifecycleEvent,
  type OrchestrationLifecycleStreamItem,
  OrchestrationV2LifecycleEventsError,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import migrate from "../persistence/Migrations/120_LifecycleWebhook.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LifecycleWebhookConfig from "./LifecycleWebhookConfig.ts";
import * as LifecycleWebhookWorker from "./LifecycleWebhookWorker.ts";
import * as SessionLifecycleEvents from "./SessionLifecycleEvents.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const projectId = ProjectId.make("my-project");
const enabled: LifecycleWebhookSettings = {
  enabled: true,
  url: "https://hooks.example.com/events?token=private-url",
  includeSubagentChildren: false,
};
const item = (sequence: number, patch: Partial<OrchestrationLifecycleEvent> = {}) => ({
  kind: "lifecycle" as const,
  sequence,
  event: {
    sequence,
    eventId: EventId.make(`event-${sequence}`),
    environmentId: EnvironmentId.make("env"),
    projectId,
    threadId: ThreadId.make("thread"),
    threadTitle: "测试 🧪",
    parentThreadId: null,
    isSubagentChild: false,
    runId: RunId.make("run"),
    status: "completed" as const,
    occurredAt: "2026-10-19T12:00:00.000Z",
    ...patch,
  },
});

interface Post {
  readonly url: string;
  readonly method: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect: RequestInit["redirect"];
}

const setup = Effect.fn("setup")(function* (
  initial: LifecycleWebhookSettings,
  responses: Array<number | "hang"> = [],
) {
  yield* migrate;
  const sql = yield* SqlClient.SqlClient;
  const secret = yield* Ref.make("test-signing-secret");
  const current = yield* SubscriptionRef.make({
    ...DEFAULT_SERVER_SETTINGS,
    lifecycleWebhook: initial,
  });
  const events = yield* Queue.unbounded<OrchestrationLifecycleStreamItem>();
  const cursors = yield* Queue.unbounded<number | undefined>();
  const requests = yield* Queue.unbounded<Post>();
  const expired = yield* Ref.make(false);
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
      yield* Queue.offer(requests, {
        method: request.method,
        url: request.url,
        body: request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
        headers: request.headers,
        redirect: Option.getOrUndefined(init)?.redirect,
      });
      const status = responses.shift() ?? 204;
      if (status === "hang") return yield* Effect.never;
      return HttpClientResponse.fromWeb(request, new Response(null, { status }));
    }),
  );
  const worker = LifecycleWebhookWorker.layer.pipe(
    Layer.provide(LifecycleWebhookConfig.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, client),
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: () =>
            Ref.get(secret).pipe(
              Effect.map((value) => Option.some(new TextEncoder().encode(value))),
            ),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: SubscriptionRef.get(current),
          subscribeChanges: Effect.succeed(SubscriptionRef.changes(current)),
        }),
        Layer.mock(SessionLifecycleEvents.SessionLifecycleEvents)({
          subscribe: ({ afterSequence }) =>
            Stream.unwrap(
              Effect.gen(function* () {
                yield* Queue.offer(cursors, afterSequence);
                if (afterSequence !== undefined && (yield* Ref.get(expired))) {
                  return Stream.fail(
                    new OrchestrationV2LifecycleEventsError({
                      reason: "cursor_expired",
                      message: "expired",
                    }),
                  );
                }
                return Stream.concat(
                  Stream.succeed({
                    kind: "ready" as const,
                    sequence: afterSequence === undefined ? 10 : 100,
                  }),
                  Stream.fromQueue(events),
                );
              }),
            ),
        }),
      ),
    ),
  );

  return {
    start: Layer.build(worker),
    set: (lifecycleWebhook: LifecycleWebhookSettings) =>
      SubscriptionRef.set(current, { ...DEFAULT_SERVER_SETTINGS, lifecycleWebhook }),
    secret,
    events,
    cursors,
    requests,
    expired,
    queue: sql`SELECT * FROM lifecycle_webhook_deliveries ORDER BY sequence`,
    cursor: sql`SELECT * FROM lifecycle_webhook_cursor`,
  };
});

it.effect("starts disabled, filters events and signs the exact JSON once per sequence", () =>
  Effect.gen(function* () {
    const test = yield* setup(DEFAULT_SERVER_SETTINGS.lifecycleWebhook);
    yield* test.start;
    yield* TestClock.adjust(0);
    assert.equal(yield* Queue.size(test.cursors), 0);
    yield* test.set({ ...enabled, projectIds: [projectId], statuses: ["completed"] });
    assert.isUndefined(yield* Queue.take(test.cursors));
    const selected = item(14);
    yield* Queue.offerAll(test.events, [
      item(11, { status: "running" }),
      item(12, { projectId: ProjectId.make("other-project") }),
      item(13, { isSubagentChild: true }),
      selected,
      selected,
    ]);
    const request = yield* Queue.take(test.requests);
    assert.equal(request.url, enabled.url);
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "manual");
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.headers["idempotency-key"], "env:14");
    assert.equal(request.headers["x-quixotic-sequence"], "14");
    const expected = NodeCrypto.createHmac("sha256", "test-signing-secret")
      .update(request.body)
      .digest("hex");
    assert.equal(request.headers["x-quixotic-signature"], `sha256=${expected}`);
    assert.deepStrictEqual(JSON.parse(request.body), {
      type: "orchestration.lifecycle",
      event: selected.event,
    });
    assert.notInclude(JSON.stringify(request), "test-signing-secret");
    yield* TestClock.adjust(0);
    assert.equal(yield* Queue.size(test.requests), 0);
    assert.deepStrictEqual(yield* test.queue, []);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "persists retry deadlines and resumes replay behind the ready watermark after restart",
  () =>
    Effect.gen(function* () {
      const test = yield* setup(enabled, [503, 307, 204]);
      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* test.start;
          assert.isUndefined(yield* Queue.take(test.cursors));
          yield* Queue.offer(test.events, item(11));
          const post = yield* Queue.take(test.requests);
          yield* TestClock.adjust(999);
          return post;
        }),
      );
      const pending = yield* test.queue;
      assert.equal(pending[0]?.attempts, 1);
      assert.notInclude(JSON.stringify([pending, yield* test.cursor]), "private-url");
      assert.notInclude(JSON.stringify(pending), "test-signing-secret");
      yield* test.start;
      assert.equal(yield* Queue.take(test.cursors), 11);
      yield* TestClock.adjust(0);
      assert.equal(yield* Queue.size(test.requests), 0);
      yield* TestClock.adjust(1);
      assert.deepStrictEqual(yield* Queue.take(test.requests), first);
      yield* Queue.offerAll(test.events, [item(11), item(12)]);
      assert.equal((yield* Queue.take(test.requests)).headers["idempotency-key"], "env:12");
      yield* TestClock.adjust(1_999);
      assert.equal(yield* Queue.size(test.requests), 0);
      yield* Ref.set(test.secret, "rotated");
      yield* TestClock.adjust(1);
      const last = yield* Queue.take(test.requests);
      assert.equal(last.body, first.body);
      assert.equal(last.headers["idempotency-key"], first.headers["idempotency-key"]);
      assert.notEqual(last.headers["x-quixotic-signature"], first.headers["x-quixotic-signature"]);
      assert.deepStrictEqual(yield* test.queue, []);
      assert.equal((yield* test.cursor)[0]?.sequence, 12);
    }).pipe(Effect.provide(database)),
);

it.effect("keeps an in-flight POST when unchanged webhook settings are decoded again", () =>
  Effect.gen(function* () {
    const active = { ...enabled, projectIds: [projectId] };
    const test = yield* setup(active, ["hang"]);
    yield* test.start;
    assert.isUndefined(yield* Queue.take(test.cursors));
    yield* Queue.offer(test.events, item(11));
    yield* Queue.take(test.requests);
    yield* test.set({ ...active, projectIds: [projectId] });
    yield* TestClock.adjust(1);
    assert.equal(yield* Queue.size(test.cursors), 0);
    assert.equal(yield* Queue.size(test.requests), 0);
    assert.equal((yield* test.queue)[0]?.attempts, 0);
  }).pipe(Effect.provide(database)),
);

it.effect("forgets pending deliveries when switched to another receiver or disabled", () =>
  Effect.gen(function* () {
    const test = yield* setup(enabled, [503, 503]);
    yield* test.start;
    assert.isUndefined(yield* Queue.take(test.cursors));
    yield* Queue.offer(test.events, item(11));
    yield* Queue.take(test.requests);
    yield* TestClock.adjust(1);
    const next = { ...enabled, url: "https://other.example.com/", includeSubagentChildren: true };
    yield* test.set(next);
    assert.isUndefined(yield* Queue.take(test.cursors));
    yield* TestClock.adjust("2 seconds");
    assert.deepStrictEqual(yield* test.queue, []);
    assert.equal(yield* Queue.size(test.requests), 0);
    yield* Queue.offer(test.events, item(12, { isSubagentChild: true }));
    assert.equal((yield* Queue.take(test.requests)).url, next.url);
    yield* test.set({ ...next, enabled: false });
    yield* TestClock.adjust("2 seconds");
    assert.deepStrictEqual(yield* test.queue, []);
    assert.deepStrictEqual(yield* test.cursor, []);
    assert.equal(yield* Queue.size(test.requests), 0);
  }).pipe(Effect.provide(database)),
);

it.effect("resubscribes live on cursor expiry and retries a persisted timeout", () =>
  Effect.gen(function* () {
    const test = yield* setup(enabled, ["hang"]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* test.start;
        assert.isUndefined(yield* Queue.take(test.cursors));
        yield* Queue.offer(test.events, item(11));
        yield* Queue.take(test.requests);
        yield* TestClock.adjust("10 seconds");
        assert.equal((yield* test.queue)[0]?.attempts, 1);
      }),
    );
    yield* Ref.set(test.expired, true);
    yield* test.start;
    assert.equal(yield* Queue.take(test.cursors), 11);
    assert.isUndefined(yield* Queue.take(test.cursors));
    yield* TestClock.adjust("1 second");
    assert.equal((yield* Queue.take(test.requests)).headers["idempotency-key"], "env:11");
    assert.deepStrictEqual(yield* test.queue, []);
  }).pipe(Effect.provide(database)),
);
