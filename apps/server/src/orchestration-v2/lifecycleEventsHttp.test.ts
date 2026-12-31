import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  OrchestrationLifecycleStreamItem,
  OrchestrationV2LifecycleEventsError,
  guestSessionCookieName,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as LifecycleEventsHttp from "./lifecycleEventsHttp.ts";
import * as SessionLifecycleEvents from "./SessionLifecycleEvents.ts";

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "lifecycle-http-test-" })),
  Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const serve = Effect.fn("test.serveLifecycleEvents")(function* (
  subscribe: SessionLifecycleEvents.SessionLifecycleEvents["Service"]["subscribe"],
) {
  const sessions = yield* SessionStore.SessionStore;
  const routes = LifecycleEventsHttp.layer.pipe(
    Layer.provideMerge(Layer.succeed(Clock.Clock, yield* Clock.Clock)),
    Layer.provideMerge(
      Layer.succeed(EnvironmentAuth.EnvironmentAuth, yield* EnvironmentAuth.EnvironmentAuth),
    ),
    Layer.provideMerge(Layer.succeed(SessionStore.SessionStore, sessions)),
    Layer.provideMerge(Layer.mock(SessionLifecycleEvents.SessionLifecycleEvents)({ subscribe })),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const reader = yield* sessions.issue({
    method: "bearer-access-token",
    scopes: [AuthOrchestrationReadScope],
  });
  const request = (query = "", headers: Record<string, string> = {}) =>
    Effect.promise(() =>
      handler(new Request(`http://localhost/api/orchestration/events${query}`, { headers })),
    );
  return {
    sessions,
    reader,
    request,
    read: (query = "", headers: Record<string, string> = {}) =>
      request(query, { authorization: `Bearer ${reader.token}`, ...headers }),
  };
});

const ready = { kind: "ready", sequence: 12 } as const;
const decodeItem = Schema.decodeSync(OrchestrationLifecycleStreamItem);
const lifecycle = (sequence: number) =>
  decodeItem({
    kind: "lifecycle",
    sequence,
    event: {
      sequence,
      eventId: `event-${sequence}`,
      environmentId: "env",
      projectId: "project",
      threadId: "thread-1",
      threadTitle: "Fix\n缓存",
      parentThreadId: null,
      isSubagentChild: false,
      runId: "run",
      status: "completed",
      occurredAt: "2026-09-01T00:00:00.000Z",
    },
  });
const frames = (response: Response) =>
  Effect.promise(async () =>
    (await response.text()).split("\n\n").filter((frame) => frame.startsWith("event:")),
  );

it.layer(layerAuth)("GET /api/orchestration/events", (it) => {
  it.effect("resumes from the last delivered event even when ready is ahead of replay", () =>
    Effect.gen(function* () {
      const { read } = yield* serve(({ threadId, afterSequence }) => {
        if (threadId !== "thread-1") return Stream.empty;
        if (afterSequence === 4) {
          return Stream.concat(
            Stream.fromArray([ready, lifecycle(5)]),
            Stream.fail(
              new OrchestrationV2LifecycleEventsError({
                reason: "stream_failed",
                message: "Replay interrupted.",
              }),
            ),
          );
        }
        return afterSequence === 5 ? Stream.fromArray([ready, lifecycle(9)]) : Stream.empty;
      });
      const query = "?afterSequence=4&threadId=thread-1";
      const first = yield* read(query);
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toContain("text/event-stream");
      expect(first.headers.get("cache-control")).toBe("no-store, no-transform");
      const initial = yield* frames(first);
      expect(initial).toEqual([
        `event: ready\ndata: ${JSON.stringify(ready)}`,
        `event: lifecycle\nid: 5\ndata: ${JSON.stringify(lifecycle(5))}`,
      ]);
      const resumed = yield* read(query, { "Last-Event-ID": "5" });
      expect(yield* frames(resumed)).toEqual([
        initial[0],
        `event: lifecycle\nid: 9\ndata: ${JSON.stringify(lifecycle(9))}`,
      ]);
    }),
  );

  it.effect(
    "rejects anonymous, guest, MCP and insufficiently scoped requests before subscribing",
    () =>
      Effect.gen(function* () {
        const { request, sessions, reader } = yield* serve(() =>
          Stream.die("unexpected subscription"),
        );
        expect((yield* request()).status).toBe(401);
        const guest = yield* request("?threadId=thread-1&share=guest", {
          cookie: `${guestSessionCookieName("guest")}=${reader.token}`,
        });
        expect(guest.status).toBe(401);
        const mcp = yield* sessions.issue({ subject: "mcp-client", method: "bearer-access-token" });
        expect((yield* request("", { authorization: `Bearer ${mcp.token}` })).status).toBe(401);
        const limited = yield* sessions.issue({ scopes: ["settings:write"] });
        const denied = yield* request("", { cookie: `${sessions.cookieName}=${limited.token}` });
        expect(denied.status).toBe(403);
        expect(yield* Effect.promise(() => denied.json())).toMatchObject({
          requiredScope: AuthOrchestrationReadScope,
        });
      }),
  );

  it.effect("rejects malformed cursors and distinguishes expired cursors before streaming", () =>
    Effect.gen(function* () {
      const { read } = yield* serve(({ afterSequence }) =>
        Stream.fail(
          new OrchestrationV2LifecycleEventsError({
            reason: afterSequence === 0 ? "cursor_expired" : "cursor_ahead",
            message: "Cursor is out of range.",
          }),
        ),
      );
      for (const query of [
        "?afterSequence=-1",
        "?afterSequence=1.2",
        "?afterSequence=9007199254740992",
        "?threadId=",
      ]) {
        expect((yield* read(query)).status).toBe(400);
      }
      expect((yield* read("?afterSequence=0", { "Last-Event-ID": "bad" })).status).toBe(400);
      const expired = yield* read("?afterSequence=0");
      expect(expired.status).toBe(410);
      expect(yield* Effect.promise(() => expired.json())).toEqual({ code: "cursor_expired" });
      expect((yield* read("?afterSequence=99")).status).toBe(409);
    }),
  );

  it.effect("ends an open stream when the authenticated session is revoked", () =>
    Effect.gen(function* () {
      const active = yield* Deferred.make<void>();
      const { reader, read, sessions } = yield* serve(() =>
        Stream.succeed(ready).pipe(
          Stream.concat(Stream.fromEffect(Deferred.succeed(active, undefined)).pipe(Stream.drain)),
          Stream.concat(Stream.never),
        ),
      );
      const response = yield* read();
      const body = yield* frames(response).pipe(Effect.forkScoped);
      yield* Deferred.await(active);
      yield* sessions.revoke(reader.sessionId);
      expect(yield* Fiber.join(body)).toEqual([
        `event: ready\nid: 12\ndata: ${JSON.stringify(ready)}`,
      ]);
      expect((yield* read()).status).toBe(401);
    }),
  );
});
