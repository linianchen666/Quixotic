import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type Project,
  type WebMcpConnectorAccessLevel,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { Etag, HttpPlatform, HttpRouter } from "effect/http";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as WebMcpConnectorService from "../../WebMcpConnectorService.ts";

function makeWebMcpTestServer(projectList: ReadonlyArray<Project>, testEnv: NodeJS.ProcessEnv) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const store = ServerSecretStore.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "web-mcp-e2e-test-" })),
      );
      const connectorLayer = WebMcpConnectorService.layer.pipe(Layer.provide(store));
      const projectsById = new Map(projectList.map((project) => [project.id, project]));
      const mockProjects = Layer.mock(ProjectService.ProjectService)({
        getById: (projectId) => Effect.succeed(Option.fromUndefinedOr(projectsById.get(projectId))),
      });
      const mockSettings = Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      });
      const mockRegistry = Layer.mock(McpSessionRegistry.McpSessionRegistry)({
        resolve: () => Effect.undefined,
      });
      const mockEnv = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-test")),
      });

      const sharedConnector = connectorLayer.pipe(
        Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      );
      const routes = McpHttpServer.layerWebMcpTransport(McpHttpServer.layerWorkspaceToolkit).pipe(
        Layer.provide(mockProjects),
        Layer.provide(mockSettings),
        Layer.provide(mockRegistry),
        Layer.provide(mockEnv),
        Layer.provide(sharedConnector),
        Layer.provide(Layer.succeed(HostProcess.Environment, testEnv)),
        Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
        Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      );

      let connectorRef: WebMcpConnectorService.WebMcpConnectorService["Service"] | undefined;
      const captureConnector = Layer.effectDiscard(
        Effect.map(WebMcpConnectorService.WebMcpConnectorService, (svc) => {
          connectorRef = svc;
        }),
      );
      const fullLayer = Layer.merge(routes, captureConnector).pipe(Layer.provide(sharedConnector));
      const { handler, dispose } = HttpRouter.toWebHandler(fullLayer, { disableLogger: true });

      const rpc = (tokenPath: string, body: unknown, sessionId?: string) =>
        Effect.promise(async () => {
          const response = await handler(
            new Request(`https://mcp.example.com${tokenPath}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                "mcp-protocol-version": "2025-06-18",
                ...(sessionId ? { "mcp-session-id": sessionId } : {}),
              },
              body: JSON.stringify(body),
            }),
          );
          const text = await response.text();
          let json: unknown = null;
          if (text.trim().length > 0) {
            const dataLine = text
              .split("\n")
              .find((line) => line.startsWith("data:"))
              ?.slice("data:".length)
              .trim();
            try {
              json = JSON.parse(dataLine ?? text);
            } catch {
              json = text;
            }
          }
          return {
            status: response.status,
            sessionId: response.headers.get("mcp-session-id"),
            json: json as any,
          };
        });

      const ensureInitialized = Effect.gen(function* () {
        if (!connectorRef) {
          yield* Effect.promise(() =>
            handler(new Request("https://mcp.example.com/mcp/k/init", { method: "POST" })),
          );
        }
        return connectorRef!;
      });

      return {
        dispose,
        configure: (input: {
          enabled: boolean;
          accessLevel: WebMcpConnectorAccessLevel;
          allowedProjectIds: ReadonlyArray<ProjectId>;
        }) =>
          Effect.flatMap(ensureInitialized, (svc) =>
            svc.update({
              enabled: input.enabled,
              accessLevel: input.accessLevel,
              publicBaseUrl: "https://mcp.example.com",
              allowedProjectIds: [...input.allowedProjectIds],
            }),
          ),
        rotate: () =>
          Effect.flatMap(ensureInitialized, (svc) => svc.rotateToken("https://mcp.example.com")),
        getState: () =>
          Effect.flatMap(ensureInitialized, (svc) => svc.getState("https://mcp.example.com")),
        rpc,
      };
    }),
    ({ dispose }) => Effect.promise(() => dispose()),
  );
}

describe("Web MCP Connector /mcp/k/:token L1-L3 workspace tools", () => {
  it.effect(
    "enforces L1/L2/L3 tool visibility, project whitelist, sandbox, env sanitization, and token rotation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "web-mcp-ws-" });
          const authorizedRoot = pathApi.join(tmpDir, "authorized");
          const unauthorizedRoot = pathApi.join(tmpDir, "unauthorized");
          yield* fs.makeDirectory(authorizedRoot, { recursive: true });
          yield* fs.makeDirectory(unauthorizedRoot, { recursive: true });
          yield* fs.writeFileString(
            pathApi.join(authorizedRoot, "app.ts"),
            "export const greeting = 'hello world';\nexport const count = 42;\n",
          );
          yield* fs.writeFileString(
            pathApi.join(authorizedRoot, ".env"),
            "DB_SECRET=super-secret\n",
          );
          const runGitInit = (args: ReadonlyArray<string>) =>
            Effect.scoped(
              spawner
                .spawn(ChildProcess.make("git", [...args], { cwd: authorizedRoot }))
                .pipe(Effect.flatMap((child) => child.exitCode)),
            );
          yield* runGitInit(["init", "-q"]);
          yield* runGitInit(["config", "user.email", "test@example.com"]);
          yield* runGitInit(["config", "user.name", "Test User"]);
          yield* runGitInit(["add", "app.ts"]);
          yield* runGitInit(["commit", "-q", "-m", "init"]);

          const authProjectId = ProjectId.make("proj-auth");
          const otherProjectId = ProjectId.make("proj-other");
          const makeProject = (id: ProjectId, cwd: string): Project =>
            ({
              id,
              title: id,
              workspaceRoot: cwd,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            }) as unknown as Project;

          const baseEnv = yield* HostProcess.Environment;
          const server = yield* makeWebMcpTestServer(
            [
              makeProject(authProjectId, authorizedRoot),
              makeProject(otherProjectId, unauthorizedRoot),
            ],
            { ...baseEnv, T3_WEB_MCP_LEAK_CHECK: "must-not-leak" },
          );

          const disabledRes = yield* server.rpc("/mcp/k/anything", {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0.0" },
            },
          });
          expect(disabledRes.status).toBe(401);

          const l1State = yield* server.configure({
            enabled: true,
            accessLevel: "l1_orchestrate",
            allowedProjectIds: [authProjectId],
          });
          const tokenPath = new URL(l1State.connectorUrl!).pathname;

          const initL1 = yield* server.rpc(tokenPath, {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "web-client", version: "1.0.0" },
            },
          });
          expect(initL1.status).toBe(200);
          const listL1 = yield* server.rpc(
            tokenPath,
            { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
            initL1.sessionId ?? undefined,
          );
          expect(listL1.json.result.tools).toEqual([]);

          yield* server.configure({
            enabled: true,
            accessLevel: "l2_read",
            allowedProjectIds: [authProjectId],
          });
          const listL2 = yield* server.rpc(
            tokenPath,
            { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
            initL1.sessionId ?? undefined,
          );
          const l2Names = (listL2.json.result.tools as Array<{ name: string }>).map((t) => t.name);
          expect(l2Names.toSorted()).toEqual([
            "workspace_git_diff",
            "workspace_git_status",
            "workspace_list_directory",
            "workspace_read_file",
            "workspace_search_files",
          ]);

          const readOk = yield* server.rpc(
            tokenPath,
            {
              jsonrpc: "2.0",
              id: 4,
              method: "tools/call",
              params: {
                name: "workspace_read_file",
                arguments: { projectId: authProjectId, path: "app.ts", startLine: 1, endLine: 1 },
              },
            },
            initL1.sessionId ?? undefined,
          );
          expect(readOk.json.result.isError).toBeFalsy();
          expect(JSON.parse(readOk.json.result.content[0].text).content).toContain("hello world");

          const readEnvBlocked = yield* server.rpc(
            tokenPath,
            {
              jsonrpc: "2.0",
              id: 5,
              method: "tools/call",
              params: {
                name: "workspace_read_file",
                arguments: { projectId: authProjectId, path: ".env" },
              },
            },
            initL1.sessionId ?? undefined,
          );
          expect(readEnvBlocked.json.result.isError).toBe(true);

          const readUnauth = yield* server.rpc(
            tokenPath,
            {
              jsonrpc: "2.0",
              id: 6,
              method: "tools/call",
              params: {
                name: "workspace_list_directory",
                arguments: { projectId: otherProjectId },
              },
            },
            initL1.sessionId ?? undefined,
          );
          expect(readUnauth.json.result.isError).toBe(true);

          yield* server.configure({
            enabled: true,
            accessLevel: "l3_write_exec",
            allowedProjectIds: [authProjectId],
          });
          const listL3 = yield* server.rpc(
            tokenPath,
            { jsonrpc: "2.0", id: 7, method: "tools/list", params: {} },
            initL1.sessionId ?? undefined,
          );
          expect(listL3.json.result.tools).toHaveLength(8);

          const writeRes = yield* server.rpc(
            tokenPath,
            {
              jsonrpc: "2.0",
              id: 8,
              method: "tools/call",
              params: {
                name: "workspace_write_file",
                arguments: {
                  projectId: authProjectId,
                  path: "notes.txt",
                  content: "alpha\nbeta\n",
                },
              },
            },
            initL1.sessionId ?? undefined,
          );
          expect(writeRes.json.result.isError).toBeFalsy();

          const editRes = yield* server.rpc(
            tokenPath,
            {
              jsonrpc: "2.0",
              id: 9,
              method: "tools/call",
              params: {
                name: "workspace_edit_file",
                arguments: {
                  projectId: authProjectId,
                  path: "notes.txt",
                  target: "beta",
                  replacement: "gamma",
                },
              },
            },
            initL1.sessionId ?? undefined,
          );
          expect(editRes.json.result.isError).toBeFalsy();

          const writtenText = yield* fs.readFileString(pathApi.join(authorizedRoot, "notes.txt"));
          expect(writtenText).toBe("alpha\ngamma\n");

          const cmdRes = yield* server.rpc(
            tokenPath,
            {
              jsonrpc: "2.0",
              id: 10,
              method: "tools/call",
              params: {
                name: "workspace_run_command",
                arguments: {
                  projectId: authProjectId,
                  command:
                    "printf '%s|%s' \"$(cat notes.txt | tr '\\n' ',')\" \"${T3_WEB_MCP_LEAK_CHECK:-clean}\"",
                },
              },
            },
            initL1.sessionId ?? undefined,
          );
          expect(cmdRes.json.result.isError).toBeFalsy();
          const cmdPayload = JSON.parse(cmdRes.json.result.content[0].text);
          expect(cmdPayload.exitCode).toBe(0);
          expect(cmdPayload.stdout).toBe("alpha,gamma,|clean");

          const afterAudit = yield* server.getState();
          expect(afterAudit.audit.length).toBeGreaterThanOrEqual(5);
          expect(afterAudit.audit.some((entry) => entry.outcome === "denied")).toBe(true);
          expect(afterAudit.audit.some((entry) => entry.tool === "workspace_run_command")).toBe(
            true,
          );

          const rotated = yield* server.rotate();
          const oldDenied = yield* server.rpc(
            tokenPath,
            { jsonrpc: "2.0", id: 11, method: "tools/list", params: {} },
            initL1.sessionId ?? undefined,
          );
          expect(oldDenied.status).toBe(401);

          const newTokenPath = new URL(rotated.connectorUrl!).pathname;
          const newInit = yield* server.rpc(newTokenPath, {
            jsonrpc: "2.0",
            id: 12,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "web-client", version: "1.0.0" },
            },
          });
          expect(newInit.status).toBe(200);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
