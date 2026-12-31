import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, AuthStandardClientScopes, EnvironmentHttpApi } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { Etag, HttpPlatform, HttpRouter } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LifecycleWebhookConfig from "./LifecycleWebhookConfig.ts";
import * as LifecycleWebhookHttp from "./LifecycleWebhookHttp.ts";

class TestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.lifecycleWebhook) {}

const url = "http://127.0.0.1:8123/events";
const secret = "signing key fixture";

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
    Layer.provide(LifecycleWebhookHttp.layer),
    Layer.provide(LifecycleWebhookConfig.layer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "webhook-http-test-" })),
    Layer.provide(AuthHttp.layerAuthenticatedAuth.pipe(Layer.provide(auth))),
    Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  return {
    request: (role: string | null, body?: unknown) =>
      handler(
        new Request("https://server.example/api/orchestration/lifecycle-webhook", {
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

it("restricts the destination and key to directly paired administrators", async () => {
  await using api = createApi();
  for (const body of [undefined, { enabled: true, url, secret }]) {
    expect((await api.request(null, body)).status).toBe(401);
    for (const denied of [
      "settings:write",
      "access:write",
      "providers:manage",
      "orchestration:read",
      "automatic",
    ]) {
      expect((await api.request(denied, body)).status).toBe(403);
    }
  }
  const initial = await api.request("admin");
  expect(await initial.json()).toEqual({
    enabled: false,
    includeSubagentChildren: false,
    url: "",
    secretConfigured: false,
  });
});

it("validates destination and signing, returning only configuration metadata even on errors", async () => {
  await using api = createApi();
  for (const invalid of [
    { enabled: true, url },
    { enabled: true, url: "", secret },
    { url: "http://public.example/events", secret },
    { url: "file:///events", secret },
    { url: "https://name:pass@receiver.example/events", secret },
    { url: "https://receiver.example/events#fragment", secret },
    { url, secret, statuses: ["unknown"] },
    { url, secret: { value: secret } },
  ]) {
    const result = await api.request("admin", invalid);
    expect(result.status).toBe(400);
    expect(await result.text()).not.toContain(secret);
  }
  const saved = await api.request("admin", { enabled: true, url, secret, statuses: ["completed"] });
  expect(saved.status).toBe(200);
  expect(saved.headers.get("cache-control")).toBe("no-store");
  const expected = {
    enabled: true,
    url,
    statuses: ["completed"],
    includeSubagentChildren: false,
    secretConfigured: true,
  };
  expect(await saved.json()).toEqual(expected);
  expect((await api.request("admin", { secret: null })).status).toBe(400);
  expect(await (await api.request("admin")).json()).toEqual(expected);
  const cleared = await api.request("admin", { enabled: false, secret: null, statuses: [] });
  expect(await cleared.json()).toEqual({
    ...expected,
    enabled: false,
    secretConfigured: false,
    statuses: [],
  });
});

it.effect(
  "separates the HMAC key from public settings and restores it after a rejected settings write",
  () =>
    Effect.gen(function* () {
      const webhook = yield* LifecycleWebhookConfig.LifecycleWebhookConfig;
      const settings = yield* ServerSettings.ServerSettingsService;
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* webhook.update({ url, secret, enabled: true });
      yield* webhook.update({ includeSubagentChildren: true });
      const original = yield* fs.readFileString(settingsPath);
      expect(original).not.toContain(secret);
      expect(JSON.parse(original).lifecycleWebhook.url).toBe(url);
      const publicSettings = ServerSettings.redactServerSettingsForClient(
        yield* settings.getSettings,
        {
          secretReferences: true,
        },
      );
      expect(publicSettings.lifecycleWebhook.url).toBe("");
      expect((yield* webhook.getDelivery).secret).toEqual(new TextEncoder().encode(secret));
      yield* fs.writeFileString(settingsPath, "{");
      const error = yield* Effect.flip(webhook.update({ secret: "rejected key" }));
      expect(error.reason).toBe("write-settings");
      yield* fs.writeFileString(settingsPath, original);
      expect((yield* webhook.getDelivery).secret).toEqual(new TextEncoder().encode(secret));
      yield* webhook.update({ secret: "rotated key" });
      expect((yield* webhook.getDelivery).secret).toEqual(new TextEncoder().encode("rotated key"));
      yield* webhook.update({ enabled: false, secret: "" });
      expect((yield* webhook.getDelivery).secret).toBeNull();
      yield* settings.updateSettings({ lifecycleWebhook: { enabled: true } });
      expect((yield* Effect.flip(webhook.getDelivery)).reason).toBe("missing-secret");
    }).pipe(
      Effect.provide(
        LifecycleWebhookConfig.layer.pipe(
          Layer.provideMerge(ServerSettings.layer),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "webhook-config-test-" }),
          ),
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);
