// @effect-diagnostics nodeBuiltinImport:off -- Copies quixotic-plugins/context7-docs and quixotic-plugins/agy-fast into isolated temp dirs and spins up a loopback mock HTTP MCP server for verification.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as PluginHost from "./PluginHost.ts";

const REPO_PLUGINS_DIR = NodePath.resolve(import.meta.dirname, "../../../../quixotic-plugins");

async function copyDir(src: string, dst: string): Promise<void> {
  await NodeFSP.mkdir(dst, { recursive: true });
  const entries = await NodeFSP.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = NodePath.join(src, entry.name);
    const dstPath = NodePath.join(dst, entry.name);
    if (entry.isDirectory()) {
      await copyDir(srcPath, dstPath);
    } else if (entry.isFile()) {
      await NodeFSP.copyFile(srcPath, dstPath);
    }
  }
}

it.effect("loads agy-fast stdio plugin locally (meshShare=false) and runs fast_quick_outline", () =>
  Effect.gen(function* () {
    const tempRoot = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quixotic-agy-fast-e2e-")),
    );
    const baseDir = NodePath.join(tempRoot, "t3");
    const sampleRepo = NodePath.join(tempRoot, "repo");
    const sampleFile = NodePath.join(sampleRepo, "sample.ts");

    yield* Effect.ensuring(
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(sampleRepo, { recursive: true });
          await NodeFSP.writeFile(
            sampleFile,
            "export function greetUser(name: string): string {\n  return `Hello ${name}`;\n}\n",
            "utf8",
          );
          await copyDir(
            NodePath.join(REPO_PLUGINS_DIR, "agy-fast"),
            NodePath.join(baseDir, "plugins", "agy-fast"),
          );
          await NodeFSP.writeFile(
            NodePath.join(baseDir, "plugins", "host-config.json"),
            JSON.stringify({ meshShareOverrides: { "agy-fast": true } }),
          );
        });

        const configLayer = ServerConfig.layerTest(baseDir, baseDir);
        const pluginHostLayer = PluginHost.layer.pipe(
          Layer.provideMerge(configLayer),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const host = yield* PluginHost.PluginHost;
          const plugins = yield* host.listPlugins();
          const agyFast = plugins.find((p) => p.id === "agy-fast");
          expect(agyFast).toBeDefined();
          expect(agyFast?.state).toBe("running");
          expect(agyFast?.meshShare).toBe(false);
          expect(yield* host.setPluginMeshShare("agy-fast", true).pipe(Effect.flip)).toMatchObject({
            code: "mesh_share_disabled",
          });
          expect(
            yield* host
              .callTool("agy-fast", "fast_quick_outline", {}, { requireMeshShare: true })
              .pipe(Effect.flip),
          ).toMatchObject({ code: "mesh_share_disabled" });
          expect(agyFast?.tools.map((tool) => tool.name)).toEqual(
            expect.arrayContaining([
              "fast_batch_search",
              "fast_apply_edits",
              "fast_read_slices",
              "fast_quick_outline",
              "fast_run_checks",
            ]),
          );

          const result = yield* host.callTool("agy-fast", "fast_quick_outline", {
            cwd: sampleRepo,
            paths: ["sample.ts"],
          });
          expect(result.isError).not.toBe(true);
          const text = result.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n");
          expect(text).toContain("greetUser");
        }).pipe(Effect.provide(pluginHostLayer));
      }),
      Effect.promise(() => NodeFSP.rm(tempRoot, { recursive: true, force: true })),
    );
  }),
);

it.effect(
  "loads context7-docs HTTP SSE plugin (meshShare=true), normalizes tool names, and forwards optional API key",
  () =>
    Effect.gen(function* () {
      const tempRoot = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quixotic-context7-e2e-")),
      );
      const baseDir = NodePath.join(tempRoot, "t3");
      const receivedApiKeys: Array<string | undefined> = [];

      const mockServer = NodeHttp.createServer(async (req, res) => {
        receivedApiKeys.push(
          typeof req.headers["context7_api_key"] === "string"
            ? req.headers["context7_api_key"]
            : undefined,
        );
        const chunks: Array<Buffer> = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const msg = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "Context7", version: "mock" },
              },
            })}\n\n`,
          );
          return;
        }
        if (msg.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (msg.method === "tools/list") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "resolve-library-id",
                    description: "Resolve Context7 library id",
                    inputSchema: {
                      type: "object",
                      properties: { libraryName: { type: "string" }, query: { type: "string" } },
                      required: ["libraryName", "query"],
                    },
                  },
                  {
                    name: "query-docs",
                    description: "Query library docs",
                    inputSchema: {
                      type: "object",
                      properties: {
                        libraryId: { type: "string" },
                        query: { type: "string" },
                      },
                      required: ["libraryId", "query"],
                    },
                  },
                ],
              },
            })}\n\n`,
          );
          return;
        }
        if (msg.method === "tools/call") {
          const params = msg.params as { readonly name: string; readonly arguments?: unknown };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      remoteTool: params.name,
                      args: params.arguments ?? {},
                    }),
                  },
                ],
              },
            })}\n\n`,
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      yield* Effect.ensuring(
        Effect.gen(function* () {
          const port = yield* Effect.promise(
            () =>
              new Promise<number>((resolve, reject) => {
                mockServer.once("error", reject);
                mockServer.listen(0, "127.0.0.1", () => {
                  const address = mockServer.address();
                  if (address && typeof address === "object") {
                    resolve(address.port);
                  } else {
                    reject(new Error("Mock server did not bind to a TCP port."));
                  }
                });
              }),
          );

          yield* Effect.promise(async () => {
            const installedDir = NodePath.join(baseDir, "plugins", "context7-docs");
            await copyDir(NodePath.join(REPO_PLUGINS_DIR, "context7-docs"), installedDir);
            await NodeFSP.writeFile(
              NodePath.join(installedDir, "config.json"),
              JSON.stringify(
                {
                  endpointUrl: `http://127.0.0.1:${port}/mcp`,
                  apiKey: "ctx7-test-key",
                },
                null,
                2,
              ),
              { encoding: "utf8", mode: 0o600 },
            );
          });

          const configLayer = ServerConfig.layerTest(baseDir, baseDir);
          const pluginHostLayer = PluginHost.layer.pipe(
            Layer.provideMerge(configLayer),
            Layer.provideMerge(NodeServices.layer),
          );

          yield* Effect.gen(function* () {
            const host = yield* PluginHost.PluginHost;
            const plugins = yield* host.listPlugins();
            const ctx7 = plugins.find((p) => p.id === "context7-docs");
            expect(ctx7).toBeDefined();
            expect(ctx7?.state).toBe("running");
            expect(ctx7?.meshShare).toBe(true);
            expect(ctx7?.config).not.toHaveProperty("apiKey", "ctx7-test-key");
            expect(ctx7?.tools.map((tool) => tool.name)).toEqual([
              "context7_resolve_library_id",
              "context7_query_docs",
            ]);

            const result = yield* host.callTool("context7-docs", "context7_resolve_library_id", {
              libraryName: "react",
              query: "React useState hook",
            });
            expect(result.isError).not.toBe(true);
            const text = result.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n");
            expect(JSON.parse(text)).toEqual({
              remoteTool: "resolve-library-id",
              args: { libraryName: "react", query: "React useState hook" },
            });
            expect(receivedApiKeys.every((key) => key === "ctx7-test-key")).toBe(true);
          }).pipe(Effect.provide(pluginHostLayer));
        }),
        Effect.promise(async () => {
          await new Promise<void>((resolve) => mockServer.close(() => resolve()));
          await NodeFSP.rm(tempRoot, { recursive: true, force: true });
        }),
      );
    }),
);
