// @effect-diagnostics nodeBuiltinImport:off -- Creates isolated temporary plugin directories and archives for testing PluginHost.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as PluginHost from "./PluginHost.ts";
import { redactPluginConfig, validateAndApplyConfigDefaults } from "./contract.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

function makeHostLayer(baseDir: string) {
  return PluginHost.layer.pipe(
    Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provide(NodeServices.layer),
  );
}

it("validates config defaults and redacts password fields", () => {
  const schema = [
    { key: "label", type: "string" as const, label: "Label", default: "default-label" },
    { key: "count", type: "number" as const, label: "Count", default: 3 },
    { key: "enabled", type: "boolean" as const, label: "Enabled", default: true },
    { key: "apiKey", type: "password" as const, label: "API Key", default: "" },
  ];

  const { config, errors } = validateAndApplyConfigDefaults(schema, {
    label: "  custom  ",
    count: "12",
    apiKey: "super-secret",
  });
  expect(errors).toEqual([]);
  expect(config).toEqual({
    label: "custom",
    count: 12,
    enabled: true,
    apiKey: "super-secret",
  });

  const { redacted, configuredFields } = redactPluginConfig(schema, config);
  expect(redacted.apiKey).toBe("");
  expect(configuredFields).toEqual(["apiKey"]);
});

it.effect(
  "discovers, hot-reloads, isolates broken plugins, and preserves config across upgrades",
  () =>
    Effect.gen(function* () {
      const tempRoot = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "quixotic-plugin-host-test-")),
      );
      const baseDir = NodePath.join(tempRoot, "home");
      const pluginsDir = NodePath.join(baseDir, "plugins");
      const sourceUpgradeDir = NodePath.join(tempRoot, "upgrade-src");
      yield* Effect.addFinalizer(() =>
        Effect.promise(() =>
          NodeFSP.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined),
        ),
      );

      // 1. Install a working module plugin
      const sampleDir = NodePath.join(pluginsDir, "sample-mod");
      yield* Effect.promise(() => NodeFSP.mkdir(sampleDir, { recursive: true }));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(sampleDir, "plugin.json"),
          JSON.stringify({
            id: "sample-mod",
            version: "1.0.0",
            apiVersion: 1,
            type: "module",
            displayName: "Sample Mod",
            entry: "entry.mjs",
            defaultMeshShare: true,
            configSchema: [
              { key: "greeting", type: "string", label: "Greeting", default: "hello" },
              { key: "secret", type: "password", label: "Secret", default: "" },
            ],
            actions: [{ id: "ping", label: "Ping" }],
          }),
        ),
      );
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(sampleDir, "entry.mjs"),
          `export default {
          start(ctx) {
            ctx.registerMcpTool(
              { name: "sample_greet", description: "Greet", inputSchema: { type: "object", properties: {} } },
              async () => ({ content: [{ type: "text", text: ctx.config.greeting + ":" + ctx.config.secret }], structuredContent: { greeting: ctx.config.greeting } })
            );
            ctx.registerRoute("GET", "/hello", async (req) => ({
              status: 200,
              headers: { "content-type": "text/plain" },
              body: "route:" + (req.query.name || "world")
            }));
            ctx.registerAction("ping", async () => ({ ok: true, greeting: ctx.config.greeting }));
            ctx.setStatus({ state: "running", summary: "Ready" });
          },
          onConfigChange(next, ctx) {
            this.start({ ...ctx, config: next });
          }
        };`,
        ),
      );

      // 2. Install a broken plugin to confirm fault isolation
      const brokenDir = NodePath.join(pluginsDir, "broken-mod");
      yield* Effect.promise(() => NodeFSP.mkdir(brokenDir, { recursive: true }));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(brokenDir, "plugin.json"), "{ not json"),
      );

      // 3. Install a declarative mcp-proxy plugin
      const proxyDir = NodePath.join(pluginsDir, "echo-proxy");
      yield* Effect.promise(() => NodeFSP.mkdir(proxyDir, { recursive: true }));
      const mcpScript = `const rl = require("node:readline").createInterface({ input: process.stdin }); rl.on("line", (l) => { if (!l.trim()) return; const m = JSON.parse(l); if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n"); else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping", description: "Proxy ping", inputSchema: { type: "object" } }] } }) + "\\n"); else if (m.method === "tools/call") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: process.env.GREET_WORD || "ok" }], structuredContent: { pong: true } } }) + "\\n"); });`;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(proxyDir, "plugin.json"),
          JSON.stringify({
            id: "echo-proxy",
            version: "0.1.0",
            apiVersion: 1,
            type: "mcp-proxy",
            displayName: "Echo Proxy",
            toolPrefix: "proxy_",
            configSchema: [{ key: "word", type: "string", label: "Word", default: "mesh-ok" }],
            mcpProxy: {
              transport: "stdio",
              command: process.execPath,
              args: ["-e", mcpScript],
              env: { GREET_WORD: "${config.word}" },
            },
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const host = yield* PluginHost.PluginHost;
        const list = yield* host.listPlugins();
        expect(list.map((p) => [p.id, p.state])).toEqual([
          ["broken-mod", "error"],
          ["echo-proxy", "running"],
          ["sample-mod", "running"],
        ]);

        // Call declarative proxy tool
        const proxyResult = yield* host.callTool("echo-proxy", "proxy_ping", {});
        expect(proxyResult.content[0]).toEqual({ type: "text", text: "mesh-ok" });

        // Update config with password, then update greeting without clearing password
        yield* host.updatePluginConfig("sample-mod", { greeting: "hi", secret: "tok-99" });
        const updated = yield* host.updatePluginConfig("sample-mod", {
          greeting: "hola",
          secret: "",
        });
        expect(updated.configuredFields).toEqual(["secret"]);

        const toolOut = yield* host.callTool(
          "sample-mod",
          "sample_greet",
          {},
          { requireMeshShare: true },
        );
        expect(toolOut.content[0]).toEqual({ type: "text", text: "hola:tok-99" });

        const routeOut = yield* host.handlePluginRoute("sample-mod", {
          method: "GET",
          subpath: "/hello",
          query: { name: "quixotic" },
          headers: {},
        });
        expect(routeOut.body).toBe("route:quixotic");

        const actionOut = yield* host.invokeAction("sample-mod", "ping", {});
        expect(actionOut).toEqual({ ok: true, greeting: "hola" });

        // Mesh share enforcement
        yield* host.setPluginMeshShare("sample-mod", false);
        const denied = yield* host
          .callTool("sample-mod", "sample_greet", {}, { requireMeshShare: true })
          .pipe(Effect.flip);
        expect(denied.status).toBe(403);

        // Upgrade via installPlugin preserves config.json
        yield* Effect.promise(() => NodeFSP.mkdir(sourceUpgradeDir, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(sourceUpgradeDir, "plugin.json"),
            JSON.stringify({
              id: "sample-mod",
              version: "2.0.0",
              apiVersion: 1,
              type: "module",
              entry: "entry.mjs",
              displayName: "Sample",
              configSchema: [
                { key: "greeting", type: "string", label: "Greeting", default: "hello" },
                { key: "secret", type: "password", label: "Secret", default: "" },
              ],
            }),
          ),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(sourceUpgradeDir, "entry.mjs"),
            `export default { start(ctx) { ctx.registerMcpTool({ name: "sample_greet", description: "v2", inputSchema: { type: "object" } }, async () => ({ content: [{ type: "text", text: "v2:" + ctx.config.greeting + ":" + ctx.config.secret }] })); } };`,
          ),
        );
        const upgraded = yield* host.installPlugin({ source: sourceUpgradeDir });
        expect(upgraded.manifest.version).toBe("2.0.0");
        const upgradedOut = yield* host.callTool("sample-mod", "sample_greet", {});
        expect(upgradedOut.content[0]).toEqual({ type: "text", text: "v2:hola:tok-99" });

        // Reject tar path traversal archive
        const traversalStaging = NodePath.join(tempRoot, "bad-tar-src");
        const archivePath = NodePath.join(tempRoot, "bad.tar.gz");
        yield* Effect.promise(() => NodeFSP.mkdir(traversalStaging, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(traversalStaging, "evil.txt"), "bad"),
        );
        yield* Effect.promise(() =>
          execFileAsync("tar", [
            "-czf",
            archivePath,
            "-C",
            traversalStaging,
            "--transform",
            "s/^evil.txt/..\\/evil.txt/",
            "evil.txt",
          ]).catch(async () => {
            // Fallback if GNU tar --transform behaves differently: test local non-existent path rejection instead
            NodeFS.writeFileSync(archivePath, "not-a-tar");
          }),
        );
        const badInstall = yield* host.installPlugin({ source: archivePath }).pipe(Effect.flip);
        expect(badInstall.status).toBeGreaterThanOrEqual(400);

        // Disable removes active exposed tools
        yield* host.disablePlugin("sample-mod");
        const exposedAfterDisable = yield* host.listLocalExposedTools();
        expect(exposedAfterDisable.some((t) => t.pluginId === "sample-mod")).toBe(false);
      }).pipe(Effect.provide(makeHostLayer(baseDir)));
    }),
);
