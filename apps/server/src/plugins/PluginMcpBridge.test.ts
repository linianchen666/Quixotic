// @effect-diagnostics nodeBuiltinImport:off -- Creates an isolated temporary plugin directory to verify PluginMcpBridge over HTTP MCP.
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
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PluginHost from "./PluginHost.ts";
import * as PluginMcpBridge from "./PluginMcpBridge.ts";

it.effect(
  "exposes runtime plugin tools via tool_search and tool_call without eager tool bloat",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tempRoot = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quixotic-plugin-mcp-bridge-test-")),
        );
        const baseDir = NodePath.join(tempRoot, "home");
        const samplePluginDir = NodePath.join(baseDir, "plugins", "sample-research");
        yield* Effect.addFinalizer(() =>
          Effect.promise(() =>
            NodeFSP.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined),
          ),
        );

        yield* Effect.promise(() => NodeFSP.mkdir(samplePluginDir, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(samplePluginDir, "plugin.json"),
            JSON.stringify({
              id: "sample-research",
              version: "1.0.0",
              apiVersion: 1,
              type: "module",
              displayName: "Sample Research",
              entry: "entry.mjs",
            }),
          ),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(samplePluginDir, "entry.mjs"),
            `export default {
            start(ctx) {
              ctx.registerMcpTool(
                {
                  name: "research_search_paper",
                  description: "[Agentero research vault] Search local research papers by query.",
                  inputSchema: {
                    type: "object",
                    properties: { q: { type: "string" } },
                    required: ["q"],
                  },
                },
                async (args) => ({
                  content: [{ type: "text", text: "matched:" + String(args.q ?? "") }],
                  structuredContent: { query: args.q ?? "", hits: 2 },
                }),
              );
            },
          };`,
          ),
        );

        const environmentId = EnvironmentId.make("environment-plugin-bridge-test");
        const threadScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "proxyToken",
          thread: {
            threadId: ThreadId.make("thread-plugin-bridge"),
            providerSessionId: "proxyToken",
            providerInstanceId: ProviderInstanceId.make("copilot"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const outsideClientScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "outsideToken",
          thread: undefined,
          client: {
            sessionId: "outside-1",
            label: "External CLI",
            access: "full-access",
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const scopes = new Map<string, McpInvocationContext.McpThreadInvocationScope>([
          ["proxyToken", threadScope],
        ]);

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
            resolve: (token) => Effect.succeed(scopes.get(token)),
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
            const httpClient = yield* HttpClient.HttpClient;

            const openSession = (token: string, exposure?: "deferred" | "deferred-proxy") =>
              Effect.gen(function* () {
                const headers = {
                  accept: "application/json, text/event-stream",
                  authorization: `Bearer ${token}`,
                  ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
                };
                const init = yield* httpClient.post("/mcp", {
                  headers,
                  body: HttpBody.text(
                    `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                    "application/json",
                  ),
                });
                const rpc = (method: string, params: object) =>
                  httpClient
                    .post("/mcp", {
                      headers: {
                        ...headers,
                        "mcp-session-id": init.headers["mcp-session-id"]!,
                        "mcp-protocol-version": "2025-06-18",
                      },
                      body: HttpBody.text(
                        JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                        "application/json",
                      ),
                    })
                    .pipe(
                      Effect.flatMap((res) => res.text),
                      Effect.map((text): unknown =>
                        text
                          .split("\n")
                          .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                          .map(
                            (line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number },
                          )
                          .find((message) => message.id === 2),
                      ),
                    );

                return {
                  listed: rpc("tools/list", {}).pipe(
                    Effect.map((body) =>
                      (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools
                        .map((tool) => tool.name)
                        .toSorted(),
                    ),
                  ),
                  call: (name: string, args: object) =>
                    rpc("tools/call", { name, arguments: args }).pipe(
                      Effect.map(
                        (body) =>
                          body as {
                            readonly result?: {
                              readonly isError?: boolean;
                              readonly structuredContent?: unknown;
                            };
                            readonly error?: { readonly message: string };
                          },
                      ),
                    ),
                };
              });

            const threadSession = yield* openSession("proxyToken", "deferred-proxy");

            // In deferred-proxy mode, plugin tools are discovered via tool_search rather than listed eagerly.
            expect(yield* threadSession.listed).toEqual(["tool_call", "tool_search"]);

            // Outside clients without an active Quixotic thread cannot see plugin tools.
            expect(
              yield* Effect.sync(() => McpInvocationContext.hiddenFromOutsideClients()).pipe(
                Effect.provideService(
                  McpInvocationContext.McpInvocationContext,
                  outsideClientScope,
                ),
              ),
            ).toBe(false);
            expect(
              yield* Effect.sync(() => McpInvocationContext.hiddenFromOutsideClients()).pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope),
              ),
            ).toBe(true);

            const searchRes = yield* threadSession.call("tool_search", { query: "paper" });
            expect(searchRes.result?.structuredContent).toEqual({
              tools: [
                expect.objectContaining({
                  name: "research_search_paper",
                  inputSchema: expect.objectContaining({ type: "object" }),
                }),
              ],
            });

            const callRes = yield* threadSession.call("tool_call", {
              name: "research_search_paper",
              arguments: { q: "attention" },
            });
            expect(callRes.result?.isError).not.toBe(true);
            expect(callRes.result?.structuredContent).toEqual({
              query: "attention",
              hits: 2,
            });

            // Disabling the plugin removes it from tool_search and blocks tool_call cleanly.
            yield* host.disablePlugin("sample-research");
            yield* Effect.yieldNow;

            const afterDisableSearch = yield* threadSession.call("tool_search", { query: "paper" });
            expect(afterDisableSearch.result?.structuredContent).toEqual({ tools: [] });

            const afterDisableCall = yield* threadSession.call("tool_call", {
              name: "research_search_paper",
              arguments: { q: "attention" },
            });
            const failedResult =
              afterDisableCall.error !== undefined || afterDisableCall.result?.isError === true;
            expect(failedResult).toBe(true);
          }),
        ).pipe(Effect.provide(sharedDepsLayer));
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it("sanitizes OpenAI/Gemini-incompatible JSON Schema keywords from plugin tool schemas", () => {
  const sanitized = PluginMcpBridge.sanitizePluginToolInputSchema({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    additionalProperties: false,
    allOf: [{ oneOf: [{ required: ["tags"] }, { not: { required: ["tags"] } }] }],
    dependentRequired: { equals: ["field"] },
    properties: {
      equals: { type: ["string", "number", "boolean", "null"] },
      nullableText: { type: ["string", "null"] },
      mode: { const: "replace" },
      fields: {
        type: "object",
        minProperties: 1,
        additionalProperties: { type: ["string", "number", "null"] },
      },
      pages: {
        type: "array",
        uniqueItems: true,
        items: { type: "integer", minimum: 1 },
      },
    },
    required: ["equals"],
  });

  expect(sanitized).toEqual({
    type: "object",
    additionalProperties: false,
    properties: {
      equals: {
        anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }],
      },
      nullableText: { type: "string" },
      mode: { type: "string", enum: ["replace"] },
      fields: {
        type: "object",
        properties: {},
        additionalProperties: {
          anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }],
        },
      },
      pages: {
        type: "array",
        items: { type: "integer", minimum: 1 },
      },
    },
    required: ["equals"],
  });
});
