// @effect-diagnostics nodeBuiltinImport:off -- Copies quixotic-plugins/agentero-research into an isolated temp environment for end-to-end verification.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PluginHost from "./PluginHost.ts";
import * as PluginMcpBridge from "./PluginMcpBridge.ts";

const REPO_AGENTERO_PLUGIN_DIR = NodePath.resolve(
  import.meta.dirname,
  "../../../../quixotic-plugins/agentero-research",
);

async function resolveRealAgenteroOrNull(): Promise<string | null> {
  const candidates = [
    NodePath.join(
      NodeOS.homedir(),
      ".local",
      "bin",
      NodePath.sep === "\\" ? "agentero.exe" : "agentero",
    ),
    "/usr/local/bin/agentero",
  ];
  for (const candidate of candidates) {
    try {
      await NodeFSP.access(candidate, NodeFS.constants.X_OK);
      const stat = await NodeFSP.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function createMockAgenteroBinary(binDir: string): Promise<string> {
  await NodeFSP.mkdir(binDir, { recursive: true });
  const scriptPath = NodePath.join(binDir, "agentero");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("agentero 0.19.1-mock\\n");
  process.exit(0);
}
if (args[0] === "vault" && args[1] === "create") {
  const target = args[args.length - 1];
  fs.mkdirSync(path.join(target, ".agentero"), { recursive: true });
  fs.writeFileSync(path.join(target, ".agentero", "vault.json"), JSON.stringify({ ok: true }));
  process.stdout.write(JSON.stringify({ outcome: "created", vault: target }) + "\\n");
  process.exit(0);
}
if (args[0] === "mcp" && args[1] === "serve") {
  const vaultIdx = args.indexOf("--vault");
  const vaultPath = vaultIdx >= 0 ? args[vaultIdx + 1] : process.cwd();
  let expectedToken = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => { expectedToken += d; });
  process.stdin.on("end", () => {
    expectedToken = expectedToken.trim();
    const server = http.createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer " + expectedToken) {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mock-agentero-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }));
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              { name: "vault_list", description: "List registered vaults", inputSchema: { type: "object", properties: {} } },
              { name: "paper_list", description: "List papers in the vault", inputSchema: { type: "object", properties: {} } },
            ],
          },
        }));
        return;
      }
      if (msg.method === "resources/read") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { contents: [{ uri: msg.params.uri, mimeType: "text/markdown", text: "# Mock Agentero Guide" }] },
        }));
        return;
      }
      if (msg.method === "tools/call") {
        const result = msg.params.name === "vault_list"
          ? { content: [{ type: "text", text: vaultPath }], structuredContent: { items: [{ path: vaultPath }] } }
          : { content: [{ type: "text", text: "[]" }], structuredContent: { items: [] } };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      process.stderr.write("MCP listening on http://127.0.0.1:" + addr.port + "/mcp\\n");
    });
    process.on("SIGTERM", () => server.close(() => process.exit(0)));
  });
}
`;
  await NodeFSP.writeFile(scriptPath, script, { encoding: "utf8", mode: 0o755 });
  await NodeFSP.chmod(scriptPath, 0o755);
  return scriptPath;
}

it.effect(
  "runs agentero-research end-to-end with vault auto-init, safe /file route, and MCP bridge",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tempRoot = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quixotic-agentero-e2e-")),
        );
        const baseDir = NodePath.join(tempRoot, "home");
        const vaultDir = NodePath.join(tempRoot, "vault");
        const outsideFile = NodePath.join(tempRoot, "outside.txt");
        const installedPluginDir = NodePath.join(baseDir, "plugins", "agentero-research");
        yield* Effect.addFinalizer(() =>
          Effect.promise(() =>
            NodeFSP.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined),
          ),
        );

        const realBinary = yield* Effect.promise(() => resolveRealAgenteroOrNull());
        const binaryPath =
          realBinary ??
          (yield* Effect.promise(() => createMockAgenteroBinary(NodePath.join(tempRoot, "bin"))));

        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(outsideFile, "TOP-SECRET-OUTSIDE", "utf8");

          await NodeFSP.mkdir(installedPluginDir, { recursive: true });
          await NodeFSP.copyFile(
            NodePath.join(REPO_AGENTERO_PLUGIN_DIR, "plugin.json"),
            NodePath.join(installedPluginDir, "plugin.json"),
          );
          await NodeFSP.copyFile(
            NodePath.join(REPO_AGENTERO_PLUGIN_DIR, "entry.mjs"),
            NodePath.join(installedPluginDir, "entry.mjs"),
          );
          await NodeFSP.writeFile(
            NodePath.join(installedPluginDir, "config.json"),
            JSON.stringify(
              {
                vaultPath: vaultDir,
                agenteroBinaryPath: binaryPath,
                allowFullText: true,
                allowWrite: true,
                allowOnline: true,
              },
              null,
              2,
            ),
            { encoding: "utf8", mode: 0o600 },
          );
        });

        const scope: McpThreadInvocationScope = {
          environmentId: EnvironmentId.make("environment-agentero-e2e"),
          requestNamespace: "e2eToken",
          thread: {
            threadId: ThreadId.make("thread-agentero-e2e"),
            providerSessionId: "e2eToken",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        const configLayer = ServerConfig.layerTest(baseDir, baseDir);
        const pluginHostLayer = PluginHost.layer.pipe(
          Layer.provideMerge(configLayer),
          Layer.provideMerge(NodeServices.layer),
        );
        const sharedDepsLayer = Layer.mergeAll(
          pluginHostLayer,
          ServerSettings.layerTest(),
          McpToolAccessTestkit.liveThreadsLayer,
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(token === "e2eToken" ? scope : undefined),
          }),
        );
        const mcpRoutesLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(McpHttpServer.layerToolSearch, PluginMcpBridge.layer),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* HttpRouter.serve(mcpRoutesLayer, {
              disableListenLog: true,
              disableLogger: true,
            }).pipe(Layer.build);

            const host = yield* PluginHost.PluginHost;
            const plugins = yield* host.listPlugins();
            expect(plugins).toHaveLength(1);
            const plugin = plugins[0]!;
            expect(plugin.id).toBe("agentero-research");
            expect(plugin.state).toBe("running");
            expect(NodeFS.existsSync(NodePath.join(vaultDir, ".agentero"))).toBe(true);

            if (realBinary !== null) {
              expect(plugin.tools.length).toBeGreaterThanOrEqual(30);
            } else {
              expect(plugin.tools.length).toBe(3);
            }
            expect(plugin.tools.some((t) => t.name === "research_guide")).toBe(true);
            expect(plugin.tools.some((t) => t.name === "research_vault_list")).toBe(true);
            expect(plugin.tools.some((t) => t.name === "research_paper_list")).toBe(true);

            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(vaultDir, "notes"), { recursive: true });
              await NodeFSP.writeFile(
                NodePath.join(vaultDir, "notes", "hello.md"),
                "# Literature Note\n",
                "utf8",
              );
              await NodeFSP.symlink(outsideFile, NodePath.join(vaultDir, "escape.md"));
            });

            // Verify /file route security (valid read, traversal, internal .agentero metadata, symlink escape, missing file)
            const validFile = yield* host.handlePluginRoute("agentero-research", {
              method: "GET",
              subpath: "/file",
              query: { path: "notes/hello.md" },
              headers: {},
            });
            expect(validFile.status).toBe(200);
            expect(validFile.headers?.["x-content-type-options"]).toBe("nosniff");
            expect(validFile.headers?.["cache-control"]).toBe("private, no-store");
            expect(Buffer.from(validFile.body as Uint8Array).toString("utf8")).toBe(
              "# Literature Note\n",
            );

            const traversalRes = yield* host.handlePluginRoute("agentero-research", {
              method: "GET",
              subpath: "/file",
              query: { path: "../outside.txt" },
              headers: {},
            });
            expect(traversalRes.status).toBe(403);

            const metadataRes = yield* host.handlePluginRoute("agentero-research", {
              method: "GET",
              subpath: "/file",
              query: { path: ".agentero/catalog.sqlite" },
              headers: {},
            });
            expect(metadataRes.status).toBe(403);

            const symlinkEscapeRes = yield* host.handlePluginRoute("agentero-research", {
              method: "GET",
              subpath: "/file",
              query: { path: "escape.md" },
              headers: {},
            });
            expect(symlinkEscapeRes.status).toBe(403);

            const missingRes = yield* host.handlePluginRoute("agentero-research", {
              method: "GET",
              subpath: "/file",
              query: { path: "notes/does-not-exist.md" },
              headers: {},
            });
            expect(missingRes.status).toBe(404);

            // Actions work cleanly
            const connAction = yield* host.invokeAction("agentero-research", "testConnection", {});
            expect(connAction.ok).toBe(true);
            const inspectAction = yield* host.invokeAction("agentero-research", "inspectVault", {});
            expect(inspectAction.ok).toBe(true);

            // End-to-end tool_search + tool_call over MCP HTTP
            const httpClient = yield* HttpClient.HttpClient;
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: "Bearer e2eToken",
              "t3-tool-exposure": "deferred-proxy",
            };
            const init = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const callMcp = (name: string, args: object) =>
              httpClient
                .post("/mcp", {
                  headers: {
                    ...headers,
                    "mcp-session-id": init.headers["mcp-session-id"]!,
                    "mcp-protocol-version": "2025-06-18",
                  },
                  body: HttpBody.text(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: 2,
                      method: "tools/call",
                      params: { name, arguments: args },
                    }),
                    "application/json",
                  ),
                })
                .pipe(
                  Effect.flatMap((res) => res.text),
                  Effect.map(
                    (text) =>
                      text
                        .split("\n")
                        .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                        .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                        .find((message) => message.id === 2) as {
                        readonly result?: {
                          readonly isError?: boolean;
                          readonly structuredContent?: unknown;
                        };
                      },
                  ),
                );

            const searchPapers = yield* callMcp("tool_search", { query: "paper" });
            const foundTools =
              (
                searchPapers.result?.structuredContent as
                  | { readonly tools?: ReadonlyArray<{ readonly name: string }> }
                  | undefined
              )?.tools ?? [];
            expect(foundTools.some((t) => t.name === "research_paper_list")).toBe(true);

            const guideRes = yield* host.callTool("agentero-research", "research_guide", {});
            expect(guideRes.isError).not.toBe(true);
            expect(guideRes.content[0]?.type).toBe("text");

            const vaultListCall = yield* callMcp("tool_call", {
              name: "research_vault_list",
              arguments: {},
            });
            expect(vaultListCall.result?.isError).not.toBe(true);

            const paperListCall = yield* callMcp("tool_call", {
              name: "research_paper_list",
              arguments: {},
            });
            expect(paperListCall.result?.isError).not.toBe(true);
          }),
        ).pipe(Effect.provide(sharedDepsLayer));
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
