// @effect-diagnostics nodeBuiltinImport:off -- Spins up an ephemeral Node HTTP server simulating a federated EasyTier peer node.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EnvironmentId, EasyTierMeshPeer } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as EasyTierMesh from "../easytier/EasyTierMesh.ts";
import * as PluginHost from "./PluginHost.ts";
import * as PluginMeshFederation from "./PluginMeshFederation.ts";

const decodeMeshPeer = Schema.decodeUnknownSync(EasyTierMeshPeer);

it.effect(
  "syncs shared EasyTier peer plugins, refreshes 401 tokens, and enforces local-wins shadowing",
  () =>
    Effect.gen(function* () {
      const tempRoot = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quixotic-plugin-federation-test-")),
      );
      const baseDir = NodePath.join(tempRoot, "home");
      const localPluginSrc = NodePath.join(tempRoot, "local-agentero-src");
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          NodeFSP.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined),
        ),
      );

      let currentPeerToken = "tok-v1";
      let forceRefreshCount = 0;
      let toolCallsWithOldToken = 0;

      const peerServer = NodeHttp.createServer(async (req, res) => {
        if (req.method === "GET" && req.url === "/api/plugins/mesh/capabilities") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              pluginApiVersion: 1,
              meshSessionScoped: true,
              sharedPluginCount: 1,
            }),
          );
          return;
        }

        const auth = req.headers.authorization;
        if (auth !== `Bearer ${currentPeerToken}`) {
          if (auth === "Bearer tok-v1") {
            toolCallsWithOldToken += 1;
          }
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }

        if (req.method === "GET" && req.url === "/api/plugins/mesh/catalog") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              plugins: [
                {
                  pluginId: "agentero-research",
                  version: "1.0.0",
                  displayName: "Agentero Research",
                  description: "Federated research vault",
                  state: "running",
                  summary: "Connected (1 tool)",
                  tools: [
                    {
                      name: "research_vault_list",
                      description: "List remote vaults",
                      inputSchema: { type: "object", properties: {} },
                      annotations: { readOnlyHint: true },
                    },
                  ],
                },
              ],
            }),
          );
          return;
        }

        if (req.method === "POST" && req.url === "/api/plugins/agentero-research/tools/call") {
          // Rotate token on the first call to force 401 -> forceRefresh retry
          if (currentPeerToken === "tok-v1" && toolCallsWithOldToken === 0) {
            currentPeerToken = "tok-v2";
            toolCallsWithOldToken += 1;
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "token_expired", message: "Bearer token expired" }));
            return;
          }
          const chunks: Array<Buffer> = [];
          for await (const chunk of req) {
            chunks.push(Buffer.from(chunk));
          }
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            readonly toolName: string;
            readonly arguments?: Record<string, unknown>;
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              isError: false,
              content: [{ type: "text", text: `remote:${body.toolName}` }],
              structuredContent: {
                from: "peer",
                toolName: body.toolName,
                args: body.arguments ?? {},
              },
            }),
          );
          return;
        }

        res.writeHead(404);
        res.end();
      });

      yield* Effect.promise(
        () => new Promise<void>((resolve) => peerServer.listen(0, "127.0.0.1", resolve)),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => new Promise<void>((resolve) => peerServer.close(() => resolve()))),
      );
      const port = (peerServer.address() as { readonly port: number }).port;
      const peerEnvId = EnvironmentId.make("peer-linux-box");
      const peer = decodeMeshPeer({
        environmentId: peerEnvId,
        label: "Linux Box",
        platform: { os: "linux", arch: "x64", machine: "linux" },
        serverVersion: "0.1.13",
        easyTierIp: "10.0.0.20",
        port,
        httpBaseUrl: `http://127.0.0.1:${port}/`,
        wsBaseUrl: `ws://127.0.0.1:${port}/`,
        online: true,
        lastSeenAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });

      const mockMeshLayer = Layer.mock(EasyTierMesh.EasyTierMesh)({
        getLocalInfo: () => ({ localIp: "10.0.0.10", cidr: "10.0.0.0/24", interfaceName: "et0" }),
        isDirectEasyTierRequest: () => false,
        refresh: () => Effect.succeed([peer]),
        getPeer: (envId) => Effect.succeed(envId === peerEnvId ? Option.some(peer) : Option.none()),
        getPeerBearerToken: (envId, options) =>
          Effect.sync(() => {
            if (envId !== peerEnvId) return Option.none();
            if (options?.forceRefresh) {
              forceRefreshCount += 1;
              currentPeerToken = "tok-v2";
            }
            return Option.some(currentPeerToken);
          }),
      });

      const hostLayer = PluginHost.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provideMerge(NodeServices.layer),
      );
      const federationLayer = PluginMeshFederation.layer.pipe(
        Layer.provideMerge(hostLayer),
        Layer.provide(mockMeshLayer),
        Layer.provide(FetchHttpClient.layer),
      );

      yield* Effect.gen(function* () {
        const host = yield* PluginHost.PluginHost;
        const federation = yield* PluginMeshFederation.PluginMeshFederation;

        const synced = yield* federation.refresh();
        expect(synced).toHaveLength(1);
        expect(synced[0]?.pluginId).toBe("agentero-research");
        expect(synced[0]?.enabled).toBe(true);
        expect(synced[0]?.shadowedByLocal).toBe(false);

        const federatedTools = yield* federation.listFederatedExposedTools();
        expect(federatedTools.map((t) => [t.source, t.toolName, t.peerEnvironmentId])).toEqual([
          ["federated", "research_vault_list", peerEnvId],
        ]);

        // Call federated tool and verify automatic 401 -> forceRefresh retry
        const callResult = yield* federation.callFederatedTool(
          peerEnvId,
          "agentero-research",
          "research_vault_list",
          { filter: "shared" },
        );
        expect(forceRefreshCount).toBe(1);
        expect(callResult.structuredContent).toEqual({
          from: "peer",
          toolName: "research_vault_list",
          args: { filter: "shared" },
        });

        // Local-wins shadowing: install a local plugin with the same id
        yield* Effect.promise(() => NodeFSP.mkdir(localPluginSrc, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(localPluginSrc, "plugin.json"),
            JSON.stringify({
              id: "agentero-research",
              version: "2.0.0",
              apiVersion: 1,
              type: "module",
              displayName: "Local Agentero",
              entry: "entry.mjs",
            }),
          ),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(localPluginSrc, "entry.mjs"),
            `export default { start(ctx) { ctx.registerMcpTool({ name: "research_vault_list", description: "Local override", inputSchema: { type: "object" } }, async () => ({ content: [{ type: "text", text: "local" }] })); } };`,
          ),
        );
        yield* host.installPlugin({ source: localPluginSrc });

        const afterLocalInstall = yield* federation.refresh();
        expect(afterLocalInstall[0]?.shadowedByLocal).toBe(true);
        expect(afterLocalInstall[0]?.enabled).toBe(false);
        expect(yield* federation.listFederatedExposedTools()).toEqual([]);

        // Disabling local plugin restores the remote peer plugin automatically
        yield* host.disablePlugin("agentero-research");
        const afterLocalDisable = yield* federation.refresh();
        expect(afterLocalDisable[0]?.shadowedByLocal).toBe(false);
        expect(afterLocalDisable[0]?.enabled).toBe(true);

        // Disabling global mesh federation clears all federated entries
        yield* host.updateHostConfig({ meshFederationEnabled: false });
        expect(yield* federation.refresh()).toEqual([]);
        expect(yield* federation.listFederatedExposedTools()).toEqual([]);
      }).pipe(Effect.provide(federationLayer));
    }),
);

it.effect(
  "skips legacy peers and peers with zero shared plugins without requesting bearer tokens",
  () =>
    Effect.gen(function* () {
      const tempRoot = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quixotic-plugin-federation-legacy-")),
      );
      const baseDir = NodePath.join(tempRoot, "home");
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          NodeFSP.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined),
        ),
      );

      let legacyCapabilitiesHits = 0;
      let emptyCapabilitiesHits = 0;
      let tokenRequestCount = 0;

      // Simulates an older server (e.g. 0.1.14-beta.4) whose SPA fallback returns HTML for unknown routes
      const legacyServer = NodeHttp.createServer((_req, res) => {
        legacyCapabilitiesHits += 1;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body>Quixotic</body></html>");
      });

      // Simulates a modern server with session-scoped mesh auth but zero shared plugins
      const emptyPeerServer = NodeHttp.createServer((req, res) => {
        if (req.method === "GET" && req.url === "/api/plugins/mesh/capabilities") {
          emptyCapabilitiesHits += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              pluginApiVersion: 1,
              meshSessionScoped: true,
              sharedPluginCount: 0,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      yield* Effect.promise(
        () => new Promise<void>((resolve) => legacyServer.listen(0, "127.0.0.1", resolve)),
      );
      yield* Effect.promise(
        () => new Promise<void>((resolve) => emptyPeerServer.listen(0, "127.0.0.1", resolve)),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => new Promise<void>((resolve) => legacyServer.close(() => resolve()))),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(
          () => new Promise<void>((resolve) => emptyPeerServer.close(() => resolve())),
        ),
      );

      const legacyPort = (legacyServer.address() as { readonly port: number }).port;
      const emptyPort = (emptyPeerServer.address() as { readonly port: number }).port;
      const legacyPeer = decodeMeshPeer({
        environmentId: EnvironmentId.make("peer-legacy-win"),
        label: "Legacy Peer",
        platform: { os: "windows", arch: "x64", machine: "win32" },
        serverVersion: "0.1.14-beta.4",
        easyTierIp: "10.0.0.11",
        port: legacyPort,
        httpBaseUrl: `http://127.0.0.1:${legacyPort}/`,
        wsBaseUrl: `ws://127.0.0.1:${legacyPort}/`,
        online: true,
        lastSeenAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });
      const emptyPeer = decodeMeshPeer({
        environmentId: EnvironmentId.make("peer-empty-node"),
        label: "Empty Peer",
        platform: { os: "linux", arch: "x64", machine: "linux" },
        serverVersion: "0.1.14-beta.7",
        easyTierIp: "10.0.0.12",
        port: emptyPort,
        httpBaseUrl: `http://127.0.0.1:${emptyPort}/`,
        wsBaseUrl: `ws://127.0.0.1:${emptyPort}/`,
        online: true,
        lastSeenAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });

      const mockMeshLayer = Layer.mock(EasyTierMesh.EasyTierMesh)({
        getLocalInfo: () => ({ localIp: "10.0.0.10", cidr: "10.0.0.0/24", interfaceName: "et0" }),
        isDirectEasyTierRequest: () => false,
        refresh: () => Effect.succeed([legacyPeer, emptyPeer]),
        getPeer: (envId) => {
          if (envId === legacyPeer.environmentId) return Effect.succeedSome(legacyPeer);
          if (envId === emptyPeer.environmentId) return Effect.succeedSome(emptyPeer);
          return Effect.succeedNone;
        },
        getPeerBearerToken: () =>
          Effect.sync(() => {
            tokenRequestCount += 1;
            return Option.some("should-never-be-called");
          }),
      });

      const hostLayer = PluginHost.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provideMerge(NodeServices.layer),
      );
      const federationLayer = PluginMeshFederation.layer.pipe(
        Layer.provideMerge(hostLayer),
        Layer.provide(mockMeshLayer),
        Layer.provide(FetchHttpClient.layer),
      );

      yield* Effect.gen(function* () {
        const federation = yield* PluginMeshFederation.PluginMeshFederation;
        const synced = yield* federation.refresh();
        expect(synced).toEqual([]);
        expect(legacyCapabilitiesHits).toBe(1);
        expect(emptyCapabilitiesHits).toBe(1);
        expect(tokenRequestCount).toBe(0);
      }).pipe(Effect.provide(federationLayer));
    }),
);
