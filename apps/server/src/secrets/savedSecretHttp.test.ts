import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentHttpApi,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Etag, HttpPlatform, HttpRouter } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { expect, it, vi } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SavedSecretVault from "./SavedSecretVault.ts";
import * as SecretRequests from "./SecretRequests.ts";
import * as SavedSecretHttp from "./savedSecretHttp.ts";

class TestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.savedSecrets) {}

const path = "/api/saved-secrets";
const fixturePassword = "test password marker";

function createApi() {
  const answer = vi.fn<SecretRequests.SecretRequests["Service"]["answer"]>(() => Effect.void);
  const store = ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "saved-secret-http-test-" })),
  );
  const vault = SavedSecretVault.layer.pipe(
    Layer.provide(Layer.merge(store, Layer.mock(SecretRequests.SecretRequests)({ answer }))),
  );
  const auth = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateHttpRequest: (request) => {
      const role = request.headers.authorization;
      if (role === undefined) {
        return Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError({}));
      }
      const scopes: ReadonlyArray<AuthEnvironmentScope> =
        role === "read-only" ? [AuthOrchestrationReadScope] : [AuthOrchestrationOperateScope];
      return Effect.succeed({
        sessionId: AuthSessionId.make("test-session"),
        method: role === "paired-cookie" ? "browser-session-cookie" : "bearer-access-token",
        subject: role === "automatic" ? "easytier-mesh:peer:client" : "paired",
        scopes,
      });
    },
  });
  const routes = HttpApiBuilder.layer(TestApi).pipe(
    Layer.provide(SavedSecretHttp.layer.pipe(Layer.provide(vault))),
    Layer.provide(SavedSecretHttp.layerNoStore),
    Layer.provide(AuthHttp.layerAuthenticatedAuth.pipe(Layer.provide(auth))),
    Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  return {
    request: (method: string, resource: string, role: string | null, body?: string) =>
      handler(
        new Request(new URL(resource, "file:///"), {
          method,
          headers: {
            ...(role === null ? {} : { authorization: role }),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body }),
        }),
      ),
    answer,
    [Symbol.asyncDispose]: dispose,
  };
}

it("requires authentication and operate scope, and blocks automatic EasyTier sessions on every endpoint", async () => {
  await using api = createApi();
  const id = "a".repeat(32);
  for (const [method, resource] of [
    ["GET", path],
    ["POST", path],
    ["PATCH", `${path}/${id}`],
    ["DELETE", `${path}/${id}`],
    ["POST", `${path}/${id}/answer`],
  ] as const) {
    const anonymous = await api.request(method, resource, null);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("cache-control")).toBe("no-store");
    const readOnly = await api.request(method, resource, "read-only");
    expect(readOnly.status).toBe(403);
    expect(readOnly.headers.get("cache-control")).toBe("no-store");
    expect(await readOnly.json()).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
    const automatic = await api.request(method, resource, "automatic");
    expect(automatic.status).toBe(403);
    expect(automatic.headers.get("cache-control")).toBe("no-store");
    expect(await automatic.json()).toMatchObject({
      message: "Pair directly with this host to use its saved passwords.",
    });
  }
  expect(api.answer).not.toHaveBeenCalled();
});

it("allows directly paired clients to save, list, authorize, update, and delete with metadata-only responses", async () => {
  await using api = createApi();
  const saved = await api.request(
    "POST",
    path,
    "paired-cookie",
    JSON.stringify({ name: "sudo", secret: fixturePassword }),
  );
  expect(saved.status).toBe(200);
  expect(saved.headers.get("cache-control")).toBe("no-store");
  const text = await saved.text();
  expect(text).not.toContain(fixturePassword);
  const { secret: entry } = JSON.parse(text);
  expect(entry).toMatchObject({ name: "sudo", lastUsedAt: null });

  const endpoint = `${path}/${entry.id}`;
  const updated = await api.request(
    "PATCH",
    endpoint,
    "paired-bearer",
    JSON.stringify({ note: "Operator access" }),
  );
  expect(updated.status).toBe(200);
  expect(updated.headers.get("cache-control")).toBe("no-store");
  expect(await updated.json()).toEqual({
    secret: { ...entry, note: "Operator access", updatedAt: expect.any(String) },
  });
  const listed = await api.request("GET", path, "paired-bearer");
  expect(listed.status).toBe(200);
  expect(listed.headers.get("cache-control")).toBe("no-store");
  const listedBody = await listed.text();
  expect(listedBody).not.toContain(fixturePassword);
  expect(JSON.parse(listedBody).secrets).toHaveLength(1);

  const answered = await api.request(
    "POST",
    `${endpoint}/answer`,
    "paired-bearer",
    JSON.stringify({ threadId: "thread", turnItemId: "request" }),
  );
  expect(answered.status).toBe(200);
  expect(answered.headers.get("cache-control")).toBe("no-store");
  const answerText = await answered.text();
  expect(answerText).not.toContain(fixturePassword);
  expect(JSON.parse(answerText)).toMatchObject({
    ok: true,
    secret: { id: entry.id, lastUsedAt: expect.any(String) },
  });
  expect(api.answer).toHaveBeenCalledExactlyOnceWith({
    threadId: "thread",
    turnItemId: "request",
    answer: { type: "save", secret: fixturePassword },
  });

  const removed = await api.request("DELETE", endpoint, "paired-cookie");
  expect(removed.status).toBe(200);
  expect(removed.headers.get("cache-control")).toBe("no-store");
  expect(await removed.json()).toEqual({ deleted: true });
});

it("uses generic errors for malformed JSON and invalid schemas containing a password", async () => {
  await using api = createApi();
  const id = "a".repeat(32);
  for (const [method, resource, body] of [
    ["POST", path, `{"secret":"${fixturePassword}"`],
    ["POST", path, JSON.stringify({ name: false, secret: fixturePassword })],
    ["PATCH", `${path}/${id}`, JSON.stringify({ secret: [fixturePassword] })],
    ["POST", `${path}/${id}/answer`, JSON.stringify({ turnItemId: [fixturePassword] })],
  ] as const) {
    const response = await api.request(method, resource, "paired-cookie", body);
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toContain(fixturePassword);
    expect(JSON.parse(text)).toMatchObject({ message: "Invalid saved secret request." });
  }
  expect(api.answer).not.toHaveBeenCalled();
});
