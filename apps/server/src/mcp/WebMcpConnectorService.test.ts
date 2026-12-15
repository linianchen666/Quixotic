import * as NodeOS from "node:os";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { describe, expect, it } from "@effect/vitest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  extractWebMcpPathToken,
  isSensitiveWorkspacePath,
  layer as webMcpConnectorLayer,
  normalizePublicBaseUrl,
  resolveSandboxedWorkspacePath,
  sanitizeCommandEnv,
  WebMcpConnectorService,
} from "./WebMcpConnectorService.ts";

function makeTestLayer() {
  const store = ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "web-mcp-connector-test-" })),
  );
  return webMcpConnectorLayer.pipe(
    Layer.provide(store),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
}

describe("WebMcpConnectorService utilities", () => {
  it("normalizes and validates public base URLs", () => {
    expect(normalizePublicBaseUrl("")).toBe("");
    expect(normalizePublicBaseUrl("  https://mcp-host.example.com///  ")).toBe(
      "https://mcp-host.example.com",
    );
    expect(normalizePublicBaseUrl("https://mcp.example.com/sub/")).toBe(
      "https://mcp.example.com/sub",
    );
    expect(normalizePublicBaseUrl("ftp://mcp.example.com")).toBeNull();
    expect(normalizePublicBaseUrl("https://user:pass@mcp.example.com")).toBeNull();
    expect(normalizePublicBaseUrl("https://mcp.example.com?foo=bar")).toBeNull();
    expect(normalizePublicBaseUrl("not-a-url")).toBeNull();
  });

  it("extracts path tokens from /mcp/k/:token", () => {
    expect(extractWebMcpPathToken("/mcp/k/abc123_XYZ")).toBe("abc123_XYZ");
    expect(extractWebMcpPathToken("/mcp/k/abc123?foo=1")).toBe("abc123");
    expect(extractWebMcpPathToken("/mcp/k/")).toBeUndefined();
    expect(extractWebMcpPathToken("/mcp/k/a/b")).toBeUndefined();
    expect(extractWebMcpPathToken("/mcp")).toBeUndefined();
  });

  it("blocks sensitive workspace files while allowing safe example templates", () => {
    const home = NodeOS.homedir();
    expect(isSensitiveWorkspacePath(".env")).toBe(true);
    expect(isSensitiveWorkspacePath("apps/server/.env.local")).toBe(true);
    expect(isSensitiveWorkspacePath(".env.production")).toBe(true);
    expect(isSensitiveWorkspacePath(".env.example")).toBe(false);
    expect(isSensitiveWorkspacePath("certs/server.key")).toBe(true);
    expect(isSensitiveWorkspacePath("certs/ca.pem")).toBe(true);
    expect(isSensitiveWorkspacePath("keys/id_ed25519")).toBe(true);
    expect(isSensitiveWorkspacePath(".git/config")).toBe(true);
    expect(isSensitiveWorkspacePath(".npmrc")).toBe(true);
    expect(isSensitiveWorkspacePath("src/index.ts")).toBe(false);
    expect(isSensitiveWorkspacePath("foo.txt", `${home}/.ssh/authorized_keys`)).toBe(true);
    expect(isSensitiveWorkspacePath("foo.txt", `${home}/.t3/userdata/secrets/master-key`)).toBe(
      true,
    );
  });

  it.effect(
    "blocks traversal, symlink escape, and sensitive files in resolveSandboxedWorkspacePath",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const pathApi = yield* Path.Path;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "web-mcp-sandbox-" });
          const workspace = pathApi.join(baseDir, "project");
          const outside = pathApi.join(baseDir, "outside");
          yield* fs.makeDirectory(workspace, { recursive: true });
          yield* fs.makeDirectory(outside, { recursive: true });
          yield* fs.writeFileString(pathApi.join(workspace, "hello.ts"), "export const x = 1;\n");
          yield* fs.writeFileString(pathApi.join(workspace, ".env"), "SECRET=123\n");
          yield* fs.writeFileString(pathApi.join(outside, "secret.txt"), "top-secret\n");
          yield* fs.symlink(outside, pathApi.join(workspace, "escape-link"));

          const valid = yield* resolveSandboxedWorkspacePath(workspace, "hello.ts", {
            mustExist: true,
          });
          expect(valid.relativePath).toBe("hello.ts");

          const traversalErr = yield* Effect.flip(
            resolveSandboxedWorkspacePath(workspace, "../outside/secret.txt"),
          );
          expect(traversalErr.message).toMatch(/escapes/i);

          const symlinkErr = yield* Effect.flip(
            resolveSandboxedWorkspacePath(workspace, "escape-link/secret.txt"),
          );
          expect(symlinkErr.message).toMatch(/outside/i);

          const sensitiveErr = yield* Effect.flip(resolveSandboxedWorkspacePath(workspace, ".env"));
          expect(sensitiveErr.message).toMatch(/sensitive/i);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("strips sensitive environment variables before spawning commands", () => {
    const sanitized = sanitizeCommandEnv({
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      T3_SERVER_TOKEN: "secret",
      OPENAI_API_KEY: "sk-test",
      CUSTOM_PASSWORD: "pw",
      AWS_SECRET_ACCESS_KEY: "aws",
      SAFE_FLAG: "1",
    });
    expect(sanitized.PATH).toBe("/usr/bin");
    expect(sanitized.SAFE_FLAG).toBe("1");
    expect(sanitized.T3_SERVER_TOKEN).toBeUndefined();
    expect(sanitized.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.CUSTOM_PASSWORD).toBeUndefined();
    expect(sanitized.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });
});

describe("WebMcpConnectorService lifecycle", () => {
  it.effect(
    "mints token on enable, authenticates path tokens, rotates immediately, and records audit entries",
    () => {
      const projA = ProjectId.make("proj-a");
      return Effect.gen(function* () {
        const svc = yield* WebMcpConnectorService;

        const initial = yield* svc.getState("https://mcp.example.com");
        expect(initial.config.enabled).toBe(false);
        expect(initial.config.accessLevel).toBe("l2_read");
        expect(initial.connectorUrl).toBeNull();

        const enabled = yield* svc.update({
          enabled: true,
          accessLevel: "l3_write_exec",
          publicBaseUrl: "https://mcp-host.example.com/",
          allowedProjectIds: [projA, projA],
        });
        expect(enabled.config.enabled).toBe(true);
        expect(enabled.config.publicBaseUrl).toBe("https://mcp-host.example.com");
        expect(enabled.config.allowedProjectIds).toEqual([projA]);
        expect(enabled.connectorUrl).toMatch(
          /^https:\/\/mcp-host\.example\.com\/mcp\/k\/[A-Za-z0-9_-]+$/u,
        );

        const firstToken = extractWebMcpPathToken(new URL(enabled.connectorUrl!).pathname)!;
        const authed = yield* svc.authenticatePathToken(firstToken);
        expect(authed?.accessLevel).toBe("l3_write_exec");
        expect(authed?.allowedProjectIds.has(projA)).toBe(true);
        expect(yield* svc.authenticatePathToken("wrong-token")).toBeUndefined();

        const rotated = yield* svc.rotateToken();
        const secondToken = extractWebMcpPathToken(new URL(rotated.connectorUrl!).pathname)!;
        expect(secondToken).not.toBe(firstToken);
        expect(yield* svc.authenticatePathToken(firstToken)).toBeUndefined();
        expect((yield* svc.authenticatePathToken(secondToken))?.accessLevel).toBe("l3_write_exec");

        yield* svc.recordAudit({
          tool: "workspace_read_file",
          projectId: projA,
          summary: "read README.md",
          outcome: "ok",
          durationMs: 12,
        });
        const afterAudit = yield* svc.getState();
        expect(afterAudit.audit).toHaveLength(1);
        expect(afterAudit.audit[0]?.tool).toBe("workspace_read_file");

        yield* svc.clearAudit();
        expect((yield* svc.getState()).audit).toHaveLength(0);

        yield* svc.update({ enabled: false });
        expect(yield* svc.authenticatePathToken(secondToken)).toBeUndefined();
      }).pipe(Effect.provide(makeTestLayer()));
    },
  );
});
