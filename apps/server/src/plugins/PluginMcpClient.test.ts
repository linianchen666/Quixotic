// @effect-diagnostics nodeBuiltinImport:off -- Spins up ephemeral loopback HTTP and stdio MCP test servers.
import * as NodeHttp from "node:http";

import { afterEach, describe, expect, it } from "@effect/vitest";
import { createPluginMcpClient, parseSseJsonRpcMessages } from "./PluginMcpClient.ts";

describe("PluginMcpClient", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop()!;
      await fn().catch(() => undefined);
    }
  });

  it("extracts matching JSON-RPC message from multi-event SSE payload", () => {
    const sse = [
      ": keepalive\n\n",
      'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n',
      'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n',
    ].join("");
    expect(parseSseJsonRpcMessages(sse, 7)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { ok: true },
    });
    expect(parseSseJsonRpcMessages(sse, 99)).toBeNull();
  });

  it("handles Streamable HTTP JSON/SSE responses, pagination, auth, and 404 session re-init", async () => {
    let initCount = 0;
    let activeSession = "session-1";
    let expiredOnce = false;
    const seenAuth: Array<string | undefined> = [];

    const server = NodeHttp.createServer(async (req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }
      const chunks: Array<Buffer> = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const msg = JSON.parse(bodyText) as {
        readonly id?: number;
        readonly method: string;
        readonly params?: Record<string, unknown>;
      };
      seenAuth.push(req.headers.authorization);

      if (msg.method === "initialize") {
        initCount += 1;
        activeSession = `session-${initCount}`;
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": activeSession,
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-06-18", capabilities: {} },
          }),
        );
        return;
      }

      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }

      const incomingSession = req.headers["mcp-session-id"];
      if (incomingSession !== activeSession) {
        res.writeHead(404);
        res.end("Session expired");
        return;
      }

      if (msg.method === "tools/list") {
        const cursor = msg.params?.cursor;
        res.writeHead(200, { "content-type": "application/json" });
        if (!cursor) {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "paper_list",
                    description: "List papers",
                    inputSchema: { type: "object" },
                  },
                ],
                nextCursor: "page-2",
              },
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "vault_list",
                    description: "List vaults",
                    inputSchema: { type: "object" },
                  },
                ],
              },
            }),
          );
        }
        return;
      }

      if (msg.method === "tools/call") {
        if (!expiredOnce && msg.params?.name === "vault_list") {
          expiredOnce = true;
          activeSession = "rotated-invalid";
          res.writeHead(404);
          res.end("Session evicted");
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: "ok" }],
              structuredContent: { called: msg.params?.name, args: msg.params?.arguments },
            },
          })}\n\n`,
        );
        return;
      }

      if (msg.method === "resources/read") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              contents: [{ uri: msg.params?.uri, mimeType: "text/markdown", text: "# Guide" }],
            },
          }),
        );
        return;
      }

      res.writeHead(400);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { readonly port: number };
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const client = await createPluginMcpClient({
      transport: "http",
      url: `http://127.0.0.1:${addr.port}/mcp`,
      bearerToken: "secret-token-123",
    });
    closers.push(() => client.close());

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["paper_list", "vault_list"]);
    expect(seenAuth.every((header) => header === "Bearer secret-token-123")).toBe(true);

    const callResult = await client.callTool("vault_list", { filter: "all" });
    expect(initCount).toBe(2);
    expect(callResult.structuredContent).toEqual({
      called: "vault_list",
      args: { filter: "all" },
    });

    const guide = await client.readResource("agentero://guide");
    expect(guide.text).toBe("# Guide");
    expect(guide.mimeType).toBe("text/markdown");
  });

  it("supports stdio MCP servers", async () => {
    const script = [
      'const readline = require("node:readline");',
      "const rl = readline.createInterface({ input: process.stdin });",
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "Echo input", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } }) + "\\n");',
      '  } else if (msg.method === "tools/call") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(msg.params.arguments.text || "") }], structuredContent: { echoed: msg.params.arguments.text } } }) + "\\n");',
      "  }",
      "});",
    ].join("\n");

    const client = await createPluginMcpClient({
      transport: "stdio",
      command: process.execPath,
      args: ["-e", script],
    });
    closers.push(() => client.close());

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo"]);

    const res = await client.callTool("echo", { text: "hello" });
    expect(res.structuredContent).toEqual({ echoed: "hello" });
  });
});
