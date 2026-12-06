import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import type { EnvironmentId } from "@t3tools/contracts";
import * as EasyTierMesh from "../easytier/EasyTierMesh.ts";
import * as PluginHost from "./PluginHost.ts";
import {
  PluginLocalizedText,
  type FederatedPluginSnapshot,
  type PluginExposedToolEntry,
  type PluginMcpToolDefinition,
  type PluginToolAnnotations,
  type PluginToolCallResult,
  type PluginToolContentPart,
} from "./contract.ts";

const MESH_POLL_INTERVAL = Duration.seconds(20);
const CATALOG_TIMEOUT_MS = 5_000;
const TOOL_CALL_TIMEOUT_MS = 35_000;

export const MeshCatalogPlugin = Schema.Struct({
  pluginId: Schema.String,
  version: Schema.String,
  displayName: PluginLocalizedText,
  description: Schema.NullOr(PluginLocalizedText),
  state: Schema.Literals(["disabled", "starting", "running", "error"]),
  summary: Schema.NullOr(PluginLocalizedText),
  tools: Schema.Array(Schema.Unknown),
});
export type MeshCatalogPlugin = typeof MeshCatalogPlugin.Type;

export const MeshCatalogResponse = Schema.Struct({
  plugins: Schema.Array(MeshCatalogPlugin),
});

export const MeshCapabilitiesResponse = Schema.Struct({
  pluginApiVersion: Schema.Number,
  meshSessionScoped: Schema.Boolean,
  sharedPluginCount: Schema.Number,
});

const decodeMeshCatalogResponse = Schema.decodeUnknownEffect(MeshCatalogResponse);
const decodeMeshCapabilitiesResponse = Schema.decodeUnknownEffect(MeshCapabilitiesResponse);

export class PluginMeshFederation extends Context.Service<
  PluginMeshFederation,
  {
    readonly listFederatedPlugins: () => Effect.Effect<ReadonlyArray<FederatedPluginSnapshot>>;
    readonly listFederatedExposedTools: () => Effect.Effect<ReadonlyArray<PluginExposedToolEntry>>;
    readonly refresh: () => Effect.Effect<ReadonlyArray<FederatedPluginSnapshot>>;
    readonly callFederatedTool: (
      peerEnvironmentId: string,
      pluginId: string,
      toolName: string,
      args: Record<string, unknown>,
    ) => Effect.Effect<PluginToolCallResult, PluginHost.PluginHostError>;
    readonly changes: Stream.Stream<void>;
  }
>()("quixotic-cli/plugins/PluginMeshFederation") {}

function normalizeRemoteTools(
  rawTools: ReadonlyArray<unknown>,
): ReadonlyArray<PluginMcpToolDefinition> {
  const out: Array<PluginMcpToolDefinition> = [];
  for (const raw of rawTools) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name) continue;
    const description = typeof item.description === "string" ? item.description : "";
    const inputSchema =
      item.inputSchema && typeof item.inputSchema === "object" && !Array.isArray(item.inputSchema)
        ? (item.inputSchema as Record<string, unknown>)
        : { type: "object", properties: {} };
    out.push({
      name,
      description,
      inputSchema,
      ...(item.annotations &&
      typeof item.annotations === "object" &&
      !Array.isArray(item.annotations)
        ? { annotations: item.annotations as PluginToolAnnotations }
        : {}),
    });
  }
  return out;
}

function federatedSignature(items: ReadonlyArray<FederatedPluginSnapshot>): string {
  return items
    .map((p) => `${p.key}|${p.enabled}|${p.state}|${p.tools.map((t) => t.name).join(",")}`)
    .join(";");
}

function normalizeRemoteToolCallResult(payload: unknown): PluginToolCallResult {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      isError: true,
      content: [{ type: "text", text: "Invalid response payload from remote EasyTier plugin." }],
    };
  }
  const obj = payload as Record<string, unknown>;
  const content: Array<PluginToolContentPart> = [];
  if (Array.isArray(obj.content)) {
    for (const part of obj.content) {
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      const item = part as Record<string, unknown>;
      if (item.type === "text" && typeof item.text === "string") {
        content.push({ type: "text", text: item.text });
      } else if (
        item.type === "image" &&
        typeof item.data === "string" &&
        typeof item.mimeType === "string"
      ) {
        content.push({ type: "image", data: item.data, mimeType: item.mimeType });
      }
    }
  }
  const structuredContent =
    obj.structuredContent &&
    typeof obj.structuredContent === "object" &&
    !Array.isArray(obj.structuredContent)
      ? (obj.structuredContent as Record<string, unknown>)
      : undefined;
  return {
    ...(obj.isError === true ? { isError: true } : {}),
    content,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

export const make = Effect.gen(function* () {
  const host = yield* PluginHost.PluginHost;
  const meshOpt = yield* Effect.serviceOption(EasyTierMesh.EasyTierMesh);
  const httpClientOpt = yield* Effect.serviceOption(HttpClient.HttpClient);
  const federatedRef = yield* Ref.make<ReadonlyArray<FederatedPluginSnapshot>>([]);
  const changesPubSub = yield* PubSub.unbounded<void>();
  const refreshPermit = yield* Semaphore.make(1);

  const emitChange = PubSub.publish(changesPubSub, undefined).pipe(Effect.asVoid);

  const buildPeerRequest = (
    url: string,
    method: "GET" | "POST",
    bearerToken: string,
    body?: unknown,
  ) => {
    const base =
      method === "POST"
        ? HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body ?? {}))
        : HttpClientRequest.get(url);
    return base.pipe(HttpClientRequest.setHeader("authorization", `Bearer ${bearerToken}`));
  };

  const fetchFromPeer = Effect.fn("PluginMeshFederation.fetchFromPeer")(function* (
    peerEnvironmentId: EnvironmentId,
    url: string,
    method: "GET" | "POST",
    timeoutMs: number,
    body?: unknown,
  ) {
    if (Option.isNone(meshOpt) || Option.isNone(httpClientOpt)) {
      return null;
    }
    const mesh = meshOpt.value;
    const httpClient = httpClientOpt.value;
    let tokenOpt = yield* mesh.getPeerBearerToken(peerEnvironmentId);
    if (Option.isNone(tokenOpt)) return null;

    let res = yield* httpClient.execute(buildPeerRequest(url, method, tokenOpt.value, body)).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.map(Option.getOrElse(() => null)),
      Effect.orElseSucceed(() => null),
    );
    if (res !== null && res.status === 401) {
      tokenOpt = yield* mesh.getPeerBearerToken(peerEnvironmentId, { forceRefresh: true });
      if (Option.isSome(tokenOpt)) {
        res = yield* httpClient.execute(buildPeerRequest(url, method, tokenOpt.value, body)).pipe(
          Effect.timeoutOption(Duration.millis(timeoutMs)),
          Effect.map(Option.getOrElse(() => null)),
          Effect.orElseSucceed(() => null),
        );
      }
    }
    return res;
  });

  const probePeerCapabilities = Effect.fn("PluginMeshFederation.probePeerCapabilities")(function* (
    baseUrl: string,
  ) {
    if (Option.isNone(httpClientOpt)) {
      return null;
    }
    const httpClient = httpClientOpt.value;
    const url = `${baseUrl}/api/plugins/mesh/capabilities`;
    const res = yield* httpClient.execute(HttpClientRequest.get(url)).pipe(
      Effect.timeoutOption(Duration.millis(CATALOG_TIMEOUT_MS)),
      Effect.map(Option.getOrElse(() => null)),
      Effect.orElseSucceed(() => null),
    );
    if (!res || res.status !== 200) return null;
    const json = yield* res.json.pipe(Effect.orElseSucceed(() => null));
    if (json === null) return null;
    return yield* decodeMeshCapabilitiesResponse(json).pipe(Effect.orElseSucceed(() => null));
  });

  const runRefresh = Effect.fn("PluginMeshFederation.runRefresh")(function* () {
    const hostConfig = yield* host.getHostConfig();
    if (
      !hostConfig.meshFederationEnabled ||
      Option.isNone(meshOpt) ||
      Option.isNone(httpClientOpt)
    ) {
      const previous = yield* Ref.get(federatedRef);
      if (previous.length > 0) {
        yield* Ref.set(federatedRef, []);
        yield* emitChange;
      }
      return [] as ReadonlyArray<FederatedPluginSnapshot>;
    }

    const mesh = meshOpt.value;
    const peers = yield* mesh.refresh().pipe(Effect.orElseSucceed(() => []));
    const localPlugins = yield* host.listPlugins();
    const activeLocalIds = new Set(
      localPlugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.id),
    );
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));

    const collected: Array<FederatedPluginSnapshot> = [];
    for (const peer of peers) {
      if (!peer.online) continue;
      const baseUrl = peer.httpBaseUrl.replace(/\/+$/u, "");
      const capabilities = yield* probePeerCapabilities(baseUrl);
      // Never mint EasyTier mesh Bearer tokens against older peers without scoped mesh sessions,
      // or peers that currently share zero plugins.
      if (!capabilities || !capabilities.meshSessionScoped || capabilities.sharedPluginCount <= 0) {
        continue;
      }
      const catalogUrl = `${baseUrl}/api/plugins/mesh/catalog`;
      const response = yield* fetchFromPeer(
        peer.environmentId,
        catalogUrl,
        "GET",
        CATALOG_TIMEOUT_MS,
      );
      if (!response || response.status !== 200) continue;
      const json = yield* response.json.pipe(Effect.orElseSucceed(() => null));
      if (json === null) continue;
      const decoded = yield* decodeMeshCatalogResponse(json).pipe(Effect.orElseSucceed(() => null));
      if (decoded === null) continue;

      for (const remote of decoded.plugins) {
        const key = `${peer.environmentId}:${remote.pluginId}`;
        const shadowedByLocal = activeLocalIds.has(remote.pluginId);
        const disabled = hostConfig.disabledFederatedPlugins[key] === true;
        collected.push({
          key,
          peerEnvironmentId: peer.environmentId,
          peerLabel: peer.label,
          peerIp: peer.easyTierIp,
          pluginId: remote.pluginId,
          version: remote.version,
          displayName: remote.displayName,
          description: remote.description,
          state: remote.state,
          summary: remote.summary,
          tools: normalizeRemoteTools(remote.tools),
          shadowedByLocal,
          enabled: !shadowedByLocal && !disabled && remote.state === "running",
          lastSyncedAt: nowIso,
        });
      }
    }

    const previous = yield* Ref.get(federatedRef);
    const prevSignature = federatedSignature(previous);
    const nextSignature = federatedSignature(collected);
    yield* Ref.set(federatedRef, collected);
    if (prevSignature !== nextSignature) {
      yield* emitChange;
    }
    return collected;
  });

  const refresh = () => refreshPermit.withPermit(runRefresh());

  // Re-evaluate shadowing/disablement when local plugins or hostConfig change.
  yield* Stream.runForEach(host.changes, () =>
    Effect.gen(function* () {
      const hostConfig = yield* host.getHostConfig();
      const localPlugins = yield* host.listPlugins();
      const activeLocalIds = new Set(
        localPlugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.id),
      );
      const current = yield* Ref.get(federatedRef);
      if (current.length === 0) return;
      const updated = hostConfig.meshFederationEnabled
        ? current.map((entry) => {
            const shadowedByLocal = activeLocalIds.has(entry.pluginId);
            const disabled = hostConfig.disabledFederatedPlugins[entry.key] === true;
            return {
              ...entry,
              shadowedByLocal,
              enabled: !shadowedByLocal && !disabled && entry.state === "running",
            };
          })
        : [];
      yield* Ref.set(federatedRef, updated);
      yield* emitChange;
    }),
  ).pipe(Effect.forkScoped);

  if (Option.isSome(meshOpt) && Option.isSome(httpClientOpt)) {
    yield* Effect.gen(function* () {
      yield* refresh().pipe(Effect.ignore);
      return yield* Effect.sleep(MESH_POLL_INTERVAL).pipe(
        Effect.andThen(refresh().pipe(Effect.ignore)),
        Effect.forever,
      );
    }).pipe(Effect.forkScoped);
  }

  return PluginMeshFederation.of({
    listFederatedPlugins: Effect.fn("PluginMeshFederation.listFederatedPlugins")(function* () {
      return yield* Ref.get(federatedRef);
    }),
    listFederatedExposedTools: Effect.fn("PluginMeshFederation.listFederatedExposedTools")(
      function* () {
        const list = yield* Ref.get(federatedRef);
        const tools: Array<PluginExposedToolEntry> = [];
        for (const plugin of list) {
          if (!plugin.enabled) continue;
          for (const def of plugin.tools) {
            tools.push({
              source: "federated",
              toolName: def.name,
              pluginId: plugin.pluginId,
              peerEnvironmentId: plugin.peerEnvironmentId,
              definition: def,
            });
          }
        }
        return tools;
      },
    ),
    refresh,
    callFederatedTool: Effect.fn("PluginMeshFederation.callFederatedTool")(
      function* (peerEnvironmentId, pluginId, toolName, args) {
        if (Option.isNone(meshOpt) || Option.isNone(httpClientOpt)) {
          return yield* new PluginHost.PluginHostError({
            status: 503,
            code: "federation_unavailable",
            message: "EasyTier mesh federation is not active on this server.",
          });
        }
        const peerOpt = yield* meshOpt.value.getPeer(peerEnvironmentId as EnvironmentId);
        if (Option.isNone(peerOpt) || !peerOpt.value.online) {
          return yield* new PluginHost.PluginHostError({
            status: 502,
            code: "peer_offline",
            message: `EasyTier node '${peerEnvironmentId}' is offline.`,
          });
        }
        const baseUrl = peerOpt.value.httpBaseUrl.replace(/\/+$/u, "");
        const callUrl = `${baseUrl}/api/plugins/${encodeURIComponent(pluginId)}/tools/call`;
        const response = yield* fetchFromPeer(
          peerOpt.value.environmentId,
          callUrl,
          "POST",
          TOOL_CALL_TIMEOUT_MS,
          { toolName, arguments: args },
        );
        if (!response) {
          return yield* new PluginHost.PluginHostError({
            status: 502,
            code: "peer_unreachable",
            message: `Could not reach EasyTier node '${peerOpt.value.label}'.`,
          });
        }
        const payload = yield* response.json.pipe(Effect.orElseSucceed(() => null));
        if (response.status >= 400) {
          const errMessage =
            payload &&
            typeof payload === "object" &&
            "message" in payload &&
            typeof payload.message === "string"
              ? payload.message
              : `Remote plugin tool failed with HTTP ${response.status}.`;
          return yield* new PluginHost.PluginHostError({
            status: response.status,
            code: "remote_tool_error",
            message: errMessage,
          });
        }
        return normalizeRemoteToolCallResult(payload);
      },
    ),
    changes: Stream.fromPubSub(changesPubSub),
  });
});

export const layer = Layer.effect(PluginMeshFederation, make);
