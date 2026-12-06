import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as EasyTierMesh from "../easytier/EasyTierMesh.ts";
import { requestUrl } from "../requestUrl.ts";
import * as PluginHost from "./PluginHost.ts";
import * as PluginMeshFederation from "./PluginMeshFederation.ts";
import { PLUGIN_API_VERSION, type PluginsOverviewResponse } from "./contract.ts";

const ToolCallBodySchema = Schema.Struct({
  toolName: Schema.String.check(Schema.isNonEmpty()),
  arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

const InstallBodySchema = Schema.Struct({
  source: Schema.String.check(Schema.isNonEmpty()),
  sha256: Schema.optionalKey(Schema.String),
});

const MeshShareBodySchema = Schema.Struct({
  meshShare: Schema.Boolean,
});

const HostConfigPatchSchema = Schema.Struct({
  meshFederationEnabled: Schema.optionalKey(Schema.Boolean),
  enabledPlugins: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  meshShareOverrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  disabledFederatedPlugins: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
});

const decodeToolCallBody = Schema.decodeUnknownEffect(ToolCallBodySchema);
const decodeInstallBody = Schema.decodeUnknownEffect(InstallBodySchema);
const decodeMeshShareBody = Schema.decodeUnknownEffect(MeshShareBodySchema);
const decodeHostConfigPatch = Schema.decodeUnknownEffect(HostConfigPatchSchema);

type RequiredScope =
  | typeof AuthOrchestrationReadScope
  | typeof AuthOrchestrationOperateScope
  | typeof AuthAccessWriteScope;

const authenticateWithScope = Effect.fnUntraced(function* (scope: RequiredScope) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(scope)) {
    return yield* failEnvironmentScopeRequired(scope);
  }
  return request;
});

function isLoopbackRequest(request: HttpServerRequest.HttpServerRequest): boolean {
  if (EasyTierMesh.hasProxyForwardingHeaders(request.headers)) {
    return false;
  }
  const source = request.source;
  if (!source || typeof source !== "object") {
    return false;
  }
  const candidate = source as {
    readonly remoteAddress?: string | null;
    readonly socket?: { readonly remoteAddress?: string | null };
  };
  const raw = candidate.socket?.remoteAddress ?? candidate.remoteAddress;
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().replace(/^::ffff:/iu, "");
  return normalized === "127.0.0.1" || normalized === "::1";
}

function pluginHostErrorResponse(
  error: PluginHost.PluginHostError,
): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(
    {
      error: error.code,
      message: error.message,
    },
    { status: error.status, headers: { "cache-control": "no-store" } },
  );
}

const authRouteErrorHandlers = {
  EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
  EnvironmentInternalError: HttpServerRespondable.toResponse,
  EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
};

const pluginRouteErrorHandlers = {
  ...authRouteErrorHandlers,
  PluginHostError: (error: PluginHost.PluginHostError) =>
    Effect.succeed(pluginHostErrorResponse(error)),
};

const parseJsonBody = Effect.fn("PluginsHttp.parseJsonBody")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  return yield* request.json.pipe(
    Effect.mapError(
      (cause) =>
        new PluginHost.PluginHostError({
          status: 400,
          code: "invalid_json",
          message: cause instanceof Error ? cause.message : "Invalid JSON request body.",
        }),
    ),
  );
});

const parseWithSchema = Effect.fn("PluginsHttp.parseWithSchema")(function* <A, E>(
  decode: (input: unknown) => Effect.Effect<A, E>,
  input: unknown,
) {
  return yield* decode(input).pipe(
    Effect.mapError(
      () =>
        new PluginHost.PluginHostError({
          status: 400,
          code: "invalid_payload",
          message: "Request body does not match expected schema.",
        }),
    ),
  );
});

function extractPluginIdFromPath(pathname: string, suffixPattern?: RegExp): string | null {
  const prefix = "/api/plugins/";
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const slashIndex = rest.indexOf("/");
  const rawId = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  if (!rawId) return null;
  if (suffixPattern && !suffixPattern.test(slashIndex === -1 ? "" : rest.slice(slashIndex))) {
    return null;
  }
  try {
    return decodeURIComponent(rawId);
  } catch {
    return null;
  }
}

const listOverviewRoute = HttpRouter.add(
  "GET",
  "/api/plugins",
  Effect.gen(function* () {
    yield* authenticateWithScope(AuthOrchestrationReadScope);
    const host = yield* PluginHost.PluginHost;
    const federationOpt = yield* Effect.serviceOption(PluginMeshFederation.PluginMeshFederation);
    const [hostConfig, localPlugins, federatedPlugins] = yield* Effect.all([
      host.getHostConfig(),
      host.listPlugins(),
      Option.isSome(federationOpt)
        ? federationOpt.value.listFederatedPlugins()
        : Effect.succeed([]),
    ]);
    const payload: PluginsOverviewResponse = {
      pluginsDir: host.getPluginsDir(),
      hostConfig,
      localPlugins,
      federatedPlugins,
    };
    return HttpServerResponse.jsonUnsafe(payload, {
      headers: { "cache-control": "no-store" },
    });
  }).pipe(Effect.catchTags(authRouteErrorHandlers)),
);

const meshCapabilitiesRoute = HttpRouter.add(
  "GET",
  "/api/plugins/mesh/capabilities",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const meshOpt = yield* Effect.serviceOption(EasyTierMesh.EasyTierMesh);
    const allowed =
      isLoopbackRequest(request) ||
      (Option.isSome(meshOpt) && meshOpt.value.isDirectEasyTierRequest(request));
    if (!allowed) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "mesh_only",
          message: "Only direct EasyTier mesh or loopback requests are allowed.",
        },
        { status: 403, headers: { "cache-control": "no-store" } },
      );
    }
    const host = yield* PluginHost.PluginHost;
    const localPlugins = yield* host.listPlugins();
    const sharedPluginCount = localPlugins.filter(
      (plugin) => plugin.enabled && plugin.meshShare,
    ).length;
    return HttpServerResponse.jsonUnsafe(
      {
        pluginApiVersion: PLUGIN_API_VERSION,
        meshSessionScoped: true,
        sharedPluginCount,
      },
      { headers: { "cache-control": "no-store" } },
    );
  }),
);

const meshCatalogRoute = HttpRouter.add(
  "GET",
  "/api/plugins/mesh/catalog",
  Effect.gen(function* () {
    yield* authenticateWithScope(AuthOrchestrationReadScope);
    const host = yield* PluginHost.PluginHost;
    const localPlugins = yield* host.listPlugins();
    const shared = localPlugins
      .filter((plugin) => plugin.enabled && plugin.meshShare)
      .map((plugin) => ({
        pluginId: plugin.id,
        version: plugin.manifest.version,
        displayName: plugin.manifest.displayName,
        description: plugin.manifest.description ?? null,
        state: plugin.state,
        summary: plugin.summary,
        tools: plugin.tools,
      }));
    return HttpServerResponse.jsonUnsafe(
      { plugins: shared },
      { headers: { "cache-control": "no-store" } },
    );
  }).pipe(Effect.catchTags(authRouteErrorHandlers)),
);

const refreshRoute = HttpRouter.add(
  "POST",
  "/api/plugins/refresh",
  Effect.gen(function* () {
    yield* authenticateWithScope(AuthAccessWriteScope);
    const host = yield* PluginHost.PluginHost;
    const federationOpt = yield* Effect.serviceOption(PluginMeshFederation.PluginMeshFederation);
    yield* host.refresh();
    if (Option.isSome(federationOpt)) {
      yield* federationOpt.value.refresh();
    }
    const [hostConfig, localPlugins, federatedPlugins] = yield* Effect.all([
      host.getHostConfig(),
      host.listPlugins(),
      Option.isSome(federationOpt)
        ? federationOpt.value.listFederatedPlugins()
        : Effect.succeed([]),
    ]);
    return HttpServerResponse.jsonUnsafe(
      {
        pluginsDir: host.getPluginsDir(),
        hostConfig,
        localPlugins,
        federatedPlugins,
      } satisfies PluginsOverviewResponse,
      { headers: { "cache-control": "no-store" } },
    );
  }).pipe(Effect.catchTags(authRouteErrorHandlers)),
);

const hostConfigRoute = HttpRouter.add(
  "PUT",
  "/api/plugins/host-config",
  Effect.gen(function* () {
    const request = yield* authenticateWithScope(AuthAccessWriteScope);
    const rawBody = yield* parseJsonBody(request);
    const patch = yield* parseWithSchema(decodeHostConfigPatch, rawBody);
    const host = yield* PluginHost.PluginHost;
    const federationOpt = yield* Effect.serviceOption(PluginMeshFederation.PluginMeshFederation);
    const updated = yield* host.updateHostConfig(patch);
    if (patch.meshFederationEnabled !== undefined && Option.isSome(federationOpt)) {
      yield* federationOpt.value.refresh().pipe(Effect.ignore);
    }
    return HttpServerResponse.jsonUnsafe(updated, {
      headers: { "cache-control": "no-store" },
    });
  }).pipe(Effect.catchTags(pluginRouteErrorHandlers)),
);

const installRoute = HttpRouter.add(
  "POST",
  "/api/plugins/install",
  Effect.gen(function* () {
    const request = yield* authenticateWithScope(AuthAccessWriteScope);
    const rawBody = yield* parseJsonBody(request);
    const payload = yield* parseWithSchema(decodeInstallBody, rawBody);
    const host = yield* PluginHost.PluginHost;
    const snapshot = yield* host.installPlugin(payload);
    return HttpServerResponse.jsonUnsafe(snapshot, {
      headers: { "cache-control": "no-store" },
    });
  }).pipe(Effect.catchTags(pluginRouteErrorHandlers)),
);

const enableRoute = HttpRouter.add(
  "POST",
  "/api/plugins/:pluginId/enable",
  Effect.gen(function* () {
    const request = yield* authenticateWithScope(AuthAccessWriteScope);
    const urlOpt = requestUrl(request);
    const pluginId = Option.isSome(urlOpt)
      ? extractPluginIdFromPath(urlOpt.value.pathname, /^\/enable$/u)
      : null;
    if (!pluginId) {
      return HttpServerResponse.jsonUnsafe({ error: "invalid_plugin_id" }, { status: 400 });
    }
    const host = yield* PluginHost.PluginHost;
    return HttpServerResponse.jsonUnsafe(yield* host.enablePlugin(pluginId), {
      headers: { "cache-control": "no-store" },
    });
  }).pipe(Effect.catchTags(pluginRouteErrorHandlers)),
);

const disableRoute = HttpRouter.add(
  "POST",
  "/api/plugins/:pluginId/disable",
  Effect.gen(function* () {
    const request = yield* authenticateWithScope(AuthAccessWriteScope);
    const urlOpt = requestUrl(request);
    const pluginId = Option.isSome(urlOpt)
      ? extractPluginIdFromPath(urlOpt.value.pathname, /^\/disable$/u)
      : null;
    if (!pluginId) {
      return HttpServerResponse.jsonUnsafe({ error: "invalid_plugin_id" }, { status: 400 });
    }
    const host = yield* PluginHost.PluginHost;
    return HttpServerResponse.jsonUnsafe(yield* host.disablePlugin(pluginId), {
      headers: { "cache-control": "no-store" },
    });
  }).pipe(Effect.catchTags(pluginRouteErrorHandlers)),
);

const reloadRoute = HttpRouter.add(
  "POST",
  "/api/plugins/:pluginId/reload",
  Effect.gen(function* () {
    const request = yield* authenticateWithScope(AuthAccessWriteScope);
    const urlOpt = requestUrl(request);
    const pluginId = Option.isSome(urlOpt)
      ? extractPluginIdFromPath(urlOpt.value.pathname, /^\/reload$/u)
      : null;
    if (!pluginId) {
      return HttpServerResponse.jsonUnsafe({ error: "invalid_plugin_id" }, { status: 400 });
    }
    const host = yield* PluginHost.PluginHost;
    return HttpServerResponse.jsonUnsafe(yield* host.reloadPlugin(pluginId), {
      headers: { "cache-control": "no-store" },
    });
  }).pipe(Effect.catchTags(pluginRouteErrorHandlers)),
);

const updateConfigRoute = HttpRouter.add(
  "PUT",
  "/api/plugins/:pluginId/config",
  Effect.gen(function* () {
    const request = yield* authenticateWithScope(AuthAccessWriteScope);
    const urlOpt = requestUrl(request);
    const pluginId = Option.isSome(urlOpt)
      ? extractPluginIdFromPath(urlOpt.value.pathname, /^\/config$/u)
      : null;
    if (!pluginId) {
      return HttpServerResponse.jsonUnsafe({ error: "invalid_plugin_id" }, { status: 400 });
    }
    const rawBody = yield* parseJsonBody(request);
    const host = yield* PluginHost.PluginHost;
    return HttpServerResponse.jsonUnsafe(yield* host.updatePluginConfig(pluginId, rawBody), {
      headers: { "cache-control": "no-store" },
    });
  }).pipe(Effect.catchTags(pluginRouteErrorHandlers)),
);

const meshShareRoute = HttpRouter.add(
  "PUT",
  "/api/plugins/:pluginId/mesh-share",
  Effect.gen(function* () {
    const request = yield* authenticateWithScope(AuthAccessWriteScope);
    const urlOpt = requestUrl(request);
    const pluginId = Option.isSome(urlOpt)
      ? extractPluginIdFromPath(urlOpt.value.pathname, /^\/mesh-share$/u)
      : null;
    if (!pluginId) {
      return HttpServerResponse.jsonUnsafe({ error: "invalid_plugin_id" }, { status: 400 });
    }
    const rawBody = yield* parseJsonBody(request);
    const payload = yield* parseWithSchema(decodeMeshShareBody, rawBody);
    const host = yield* PluginHost.PluginHost;
    return HttpServerResponse.jsonUnsafe(
      yield* host.setPluginMeshShare(pluginId, payload.meshShare),
      { headers: { "cache-control": "no-store" } },
    );
  }).pipe(Effect.catchTags(pluginRouteErrorHandlers)),
);

const callToolRoute = HttpRouter.add(
  "POST",
  "/api/plugins/:pluginId/tools/call",
  Effect.gen(function* () {
    const request = yield* authenticateWithScope(AuthOrchestrationOperateScope);
    const urlOpt = requestUrl(request);
    const pluginId = Option.isSome(urlOpt)
      ? extractPluginIdFromPath(urlOpt.value.pathname, /^\/tools\/call$/u)
      : null;
    if (!pluginId) {
      return HttpServerResponse.jsonUnsafe({ error: "invalid_plugin_id" }, { status: 400 });
    }
    const rawBody = yield* parseJsonBody(request);
    const payload = yield* parseWithSchema(decodeToolCallBody, rawBody);
    const host = yield* PluginHost.PluginHost;
    const result = yield* host.callTool(pluginId, payload.toolName, payload.arguments ?? {}, {
      requireMeshShare: !isLoopbackRequest(request),
    });
    return HttpServerResponse.jsonUnsafe(result, {
      headers: { "cache-control": "no-store" },
    });
  }).pipe(Effect.catchTags(pluginRouteErrorHandlers)),
);

const invokeActionRoute = HttpRouter.add(
  "POST",
  "/api/plugins/:pluginId/actions/:actionId",
  Effect.gen(function* () {
    const request = yield* authenticateWithScope(AuthOrchestrationOperateScope);
    const urlOpt = requestUrl(request);
    if (Option.isNone(urlOpt)) {
      return HttpServerResponse.jsonUnsafe({ error: "bad_request" }, { status: 400 });
    }
    const match = /^\/api\/plugins\/([^/]+)\/actions\/([^/]+)$/u.exec(urlOpt.value.pathname);
    if (!match) {
      return HttpServerResponse.jsonUnsafe({ error: "invalid_action_path" }, { status: 400 });
    }
    const pluginId = decodeURIComponent(match[1]!);
    const actionId = decodeURIComponent(match[2]!);
    const bodyOpt = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const payload =
      bodyOpt && typeof bodyOpt === "object" && !Array.isArray(bodyOpt)
        ? (bodyOpt as Record<string, unknown>)
        : {};
    const host = yield* PluginHost.PluginHost;
    const result = yield* host.invokeAction(pluginId, actionId, payload);
    return HttpServerResponse.jsonUnsafe(result, {
      headers: { "cache-control": "no-store" },
    });
  }).pipe(Effect.catchTags(pluginRouteErrorHandlers)),
);

const uninstallRoute = HttpRouter.add(
  "DELETE",
  "/api/plugins/:pluginId",
  Effect.gen(function* () {
    const request = yield* authenticateWithScope(AuthAccessWriteScope);
    const urlOpt = requestUrl(request);
    const pluginId = Option.isSome(urlOpt)
      ? extractPluginIdFromPath(urlOpt.value.pathname, /^$/u)
      : null;
    if (!pluginId) {
      return HttpServerResponse.jsonUnsafe({ error: "invalid_plugin_id" }, { status: 400 });
    }
    const removeConfig = Option.getOrUndefined(urlOpt)?.searchParams.get("removeConfig") === "true";
    const host = yield* PluginHost.PluginHost;
    yield* host.uninstallPlugin(pluginId, { removeConfig });
    return HttpServerResponse.empty({ status: 204 });
  }).pipe(Effect.catchTags(pluginRouteErrorHandlers)),
);

const customPluginRoute = HttpRouter.add(
  "*",
  "/api/plugins/:pluginId/routes/*",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const requiredScope =
      request.method === "GET" || request.method === "HEAD"
        ? AuthOrchestrationReadScope
        : AuthOrchestrationOperateScope;
    yield* authenticateWithScope(requiredScope);

    const urlOpt = requestUrl(request);
    if (Option.isNone(urlOpt)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    const match = /^\/api\/plugins\/([^/]+)\/routes(\/.*)?$/u.exec(urlOpt.value.pathname);
    if (!match) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const pluginId = decodeURIComponent(match[1]!);
    const subpath = match[2] || "/";
    const query: Record<string, string> = {};
    for (const [k, v] of urlOpt.value.searchParams.entries()) {
      query[k] = v;
    }
    const isBodyless = request.method === "GET" || request.method === "HEAD";
    const bodyText = isBodyless
      ? undefined
      : yield* request.text.pipe(Effect.orElseSucceed(() => undefined));

    const host = yield* PluginHost.PluginHost;
    const result = yield* host.handlePluginRoute(
      pluginId,
      {
        method: request.method,
        subpath,
        query,
        headers: request.headers as Readonly<Record<string, string | undefined>>,
        ...(bodyText !== undefined ? { bodyText } : {}),
      },
      { requireMeshShare: !isLoopbackRequest(request) },
    );

    if (result.body instanceof Uint8Array) {
      return HttpServerResponse.uint8Array(result.body, {
        status: result.status,
        ...(result.headers ? { headers: result.headers } : {}),
      });
    }
    return HttpServerResponse.text(result.body, {
      status: result.status,
      ...(result.headers ? { headers: result.headers } : {}),
    });
  }).pipe(Effect.catchTags(pluginRouteErrorHandlers)),
);

export const layer = Layer.mergeAll(
  listOverviewRoute,
  meshCapabilitiesRoute,
  meshCatalogRoute,
  refreshRoute,
  hostConfigRoute,
  installRoute,
  enableRoute,
  disableRoute,
  reloadRoute,
  updateConfigRoute,
  meshShareRoute,
  callToolRoute,
  invokeActionRoute,
  uninstallRoute,
  customPluginRoute,
);
