import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, AuthStandardClientScopes, EnvironmentHttpApi } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Etag, HttpPlatform, HttpRouter } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as SessionWatchdog from "./SessionWatchdog.ts";
import * as SessionWatchdogHttp from "./SessionWatchdogHttp.ts";

class TestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.sessionWatchdog) {}

function createApi() {
  const auth = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateHttpRequest: (request) => {
      const role = request.headers.authorization;
      if (role === undefined) {
        return Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError({}));
      }
      return Effect.succeed({
        sessionId: AuthSessionId.make("test-session"),
        method: "bearer-access-token",
        subject: role === "automatic" ? "easytier-mesh:peer:client" : "paired",
        scopes: AuthStandardClientScopes.filter((scope) => scope !== role),
      });
    },
  });
  const routes = HttpApiBuilder.layer(TestApi).pipe(
    Layer.provide(SessionWatchdogHttp.layer),
    Layer.provide(
      Layer.mock(SessionWatchdog.SessionWatchdog)({
        get: () => Effect.succeed({ enabled: false, attempt: 0, nextAttemptAt: null }),
        set: (threadId, enabled) =>
          Effect.succeed({
            enabled: enabled && threadId === "thread-one",
            attempt: 0,
            nextAttemptAt: null,
          }),
      }),
    ),
    Layer.provide(AuthHttp.layerAuthenticatedAuth.pipe(Layer.provide(auth))),
    Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  return {
    request: (role: string | null, body?: unknown) =>
      handler(
        new Request("https://server.example/api/orchestration/threads/thread-one/watchdog", {
          method: body === undefined ? "GET" : "PATCH",
          headers: {
            ...(role === null ? {} : { authorization: role }),
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      ),
    [Symbol.asyncDispose]: dispose,
  };
}

it("requires a directly paired operator to change a thread's watchdog", async () => {
  await using api = createApi();
  expect((await api.request(null)).status).toBe(401);
  expect((await api.request("orchestration:read")).status).toBe(403);
  for (const role of [
    "automatic",
    "settings:write",
    "orchestration:operate",
    "orchestration:read",
  ]) {
    expect((await api.request(role, { enabled: true })).status).toBe(403);
  }
  const read = await api.request("orchestration:operate");
  expect(read.status).toBe(200);
  expect(read.headers.get("cache-control")).toBe("no-store");
  expect(await read.json()).toMatchObject({ enabled: false });
  for (const enabled of [true, false]) {
    const result = await api.request("paired", { enabled });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ enabled, attempt: 0, nextAttemptAt: null });
  }
});
