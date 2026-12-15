import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthSettingsWriteScope,
  EnvironmentHttpApi,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Etag, HttpPlatform, HttpRouter } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { expect, it } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as WebMcpConnectorHttp from "./webMcpConnectorHttp.ts";
import * as WebMcpConnectorService from "./WebMcpConnectorService.ts";

class TestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.webMcpConnector) {}

const basePath = "/api/web-mcp-connector";

function createApi() {
  const store = ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "web-mcp-http-test-" })),
  );
  const service = WebMcpConnectorService.layer.pipe(Layer.provide(store));
  const auth = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateHttpRequest: (request) => {
      const role = request.headers.authorization;
      if (role === undefined) {
        return Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError({}));
      }
      const scopes: ReadonlyArray<AuthEnvironmentScope> =
        role === "read-only"
          ? [AuthOrchestrationReadScope]
          : role === "operate-only"
            ? [AuthOrchestrationOperateScope]
            : [AuthSettingsWriteScope, AuthOrchestrationOperateScope];
      return Effect.succeed({
        sessionId: AuthSessionId.make("test-session"),
        method: "bearer-access-token",
        subject: role === "automatic" ? "easytier-mesh:peer:client" : "paired",
        scopes,
      });
    },
  });
  const routes = HttpApiBuilder.layer(TestApi).pipe(
    Layer.provide(WebMcpConnectorHttp.layer.pipe(Layer.provide(service))),
    Layer.provide(AuthHttp.layerAuthenticatedAuth.pipe(Layer.provide(auth))),
    Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  return {
    request: (method: string, resource: string, role: string | null, body?: string) =>
      handler(
        new Request(new URL(resource, "https://mcp-host.example.com"), {
          method,
          headers: {
            ...(role === null ? {} : { authorization: role }),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body }),
        }),
      ),
    [Symbol.asyncDispose]: dispose,
  };
}

it("enforces settings:write + orchestration:operate and blocks automatic EasyTier sessions", async () => {
  await using api = createApi();
  for (const [method, resource, body] of [
    ["GET", basePath, undefined],
    ["PATCH", basePath, "{}"],
    ["POST", `${basePath}/rotate-token`, undefined],
    ["DELETE", `${basePath}/audit`, undefined],
  ] as const) {
    expect((await api.request(method, resource, null, body)).status).toBe(401);
    expect((await api.request(method, resource, "read-only", body)).status).toBe(403);
    expect((await api.request(method, resource, "operate-only", body)).status).toBe(403);
    expect((await api.request(method, resource, "automatic", body)).status).toBe(403);
  }
});

it("updates L1-L3 config, rotates secret key, and sends Cache-Control: no-store", async () => {
  await using api = createApi();

  const initial = await api.request("GET", basePath, "admin");
  expect(initial.status).toBe(200);
  expect(initial.headers.get("cache-control")).toContain("no-store");
  const initialBody = (await initial.json()) as {
    config: { enabled: boolean; accessLevel: string };
    connectorUrl: string | null;
  };
  expect(initialBody.config.enabled).toBe(false);
  expect(initialBody.connectorUrl).toBeNull();

  const updated = await api.request(
    "PATCH",
    basePath,
    "admin",
    JSON.stringify({
      enabled: true,
      accessLevel: "l3_write_exec",
      publicBaseUrl: "https://mcp-test.example.com",
      allowedProjectIds: ["proj-1"],
    }),
  );
  expect(updated.status).toBe(200);
  const updatedBody = (await updated.json()) as {
    config: { enabled: boolean; accessLevel: string; allowedProjectIds: string[] };
    connectorUrl: string | null;
  };
  expect(updatedBody.config.enabled).toBe(true);
  expect(updatedBody.config.accessLevel).toBe("l3_write_exec");
  expect(updatedBody.config.allowedProjectIds).toEqual(["proj-1"]);
  expect(updatedBody.connectorUrl).toMatch(/^https:\/\/mcp-test\.example\.com\/mcp\/k\//u);

  const rotated = await api.request("POST", `${basePath}/rotate-token`, "admin");
  expect(rotated.status).toBe(200);
  const rotatedBody = (await rotated.json()) as { connectorUrl: string | null };
  expect(rotatedBody.connectorUrl).not.toBe(updatedBody.connectorUrl);

  const invalidUrl = await api.request(
    "PATCH",
    basePath,
    "admin",
    JSON.stringify({ publicBaseUrl: "javascript:alert(1)" }),
  );
  expect(invalidUrl.status).toBe(400);
});
