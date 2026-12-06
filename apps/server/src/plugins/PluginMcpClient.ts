// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off -- Standalone Node HTTP/stdio JSON-RPC client exposed directly to dependency-free ESM plugins.
import * as NodeChildProcess from "node:child_process";

import type {
  PluginMcpClientHandle,
  PluginMcpClientOptions,
  PluginMcpToolDefinition,
  PluginToolCallResult,
  PluginToolContentPart,
} from "./contract.ts";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MCP_PROTOCOL_VERSION = "2025-06-18";

interface JsonRpcResponse {
  readonly jsonrpc?: string;
  readonly id?: number | string | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code?: number;
    readonly message?: string;
    readonly data?: unknown;
  };
}

export function parseSseJsonRpcMessages(
  sseText: string,
  expectedId: number | string,
): JsonRpcResponse | null {
  const blocks = sseText.split(/\r?\n\r?\n/u);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines: Array<string> = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponse;
      if (parsed && typeof parsed === "object" && parsed.id === expectedId) {
        return parsed;
      }
    } catch {
      // Ignore malformed SSE comment/heartbeat chunks.
    }
  }
  return null;
}

function normalizeToolsList(rawResult: unknown): ReadonlyArray<PluginMcpToolDefinition> {
  if (!rawResult || typeof rawResult !== "object") return [];
  const tools = (rawResult as { readonly tools?: unknown }).tools;
  if (!Array.isArray(tools)) return [];
  const normalized: Array<PluginMcpToolDefinition> = [];
  for (const entry of tools) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!name) continue;
    const description = typeof rec.description === "string" ? rec.description : "";
    const inputSchema =
      rec.inputSchema && typeof rec.inputSchema === "object" && !Array.isArray(rec.inputSchema)
        ? (rec.inputSchema as Record<string, unknown>)
        : { type: "object", properties: {} };
    const annotationsRaw =
      rec.annotations && typeof rec.annotations === "object" && !Array.isArray(rec.annotations)
        ? (rec.annotations as Record<string, unknown>)
        : undefined;
    normalized.push({
      name,
      description,
      inputSchema,
      ...(annotationsRaw
        ? {
            annotations: {
              ...(typeof annotationsRaw.title === "string" ? { title: annotationsRaw.title } : {}),
              ...(typeof annotationsRaw.readOnlyHint === "boolean"
                ? { readOnlyHint: annotationsRaw.readOnlyHint }
                : {}),
              ...(typeof annotationsRaw.destructiveHint === "boolean"
                ? { destructiveHint: annotationsRaw.destructiveHint }
                : {}),
              ...(typeof annotationsRaw.idempotentHint === "boolean"
                ? { idempotentHint: annotationsRaw.idempotentHint }
                : {}),
              ...(typeof annotationsRaw.openWorldHint === "boolean"
                ? { openWorldHint: annotationsRaw.openWorldHint }
                : {}),
            },
          }
        : {}),
    });
  }
  return normalized;
}

function normalizeToolCallResult(rawResult: unknown): PluginToolCallResult {
  if (!rawResult || typeof rawResult !== "object") {
    return {
      content: [{ type: "text", text: JSON.stringify(rawResult ?? null) }],
    };
  }
  const rec = rawResult as Record<string, unknown>;
  const content: Array<PluginToolContentPart> = [];
  if (Array.isArray(rec.content)) {
    for (const part of rec.content) {
      if (!part || typeof part !== "object") continue;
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
    rec.structuredContent &&
    typeof rec.structuredContent === "object" &&
    !Array.isArray(rec.structuredContent)
      ? (rec.structuredContent as Record<string, unknown>)
      : undefined;
  if (content.length === 0 && structuredContent !== undefined) {
    content.push({ type: "text", text: JSON.stringify(structuredContent) });
  }
  return {
    ...(rec.isError === true ? { isError: true } : {}),
    content,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

function createHttpMcpClient(options: PluginMcpClientOptions): PluginMcpClientHandle {
  const url = options.url?.trim() ?? "";
  if (!url) {
    throw new Error("HTTP MCP client requires a URL.");
  }
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let sessionId: string | null = null;
  let initialized = false;
  let initPromise: Promise<void> | null = null;
  let nextId = 1;
  let closed = false;

  const buildHeaders = (includeSession: boolean): Record<string, string> => ({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    ...options.headers,
    ...(options.bearerToken ? { authorization: `Bearer ${options.bearerToken}` } : {}),
    ...(includeSession && sessionId ? { "mcp-session-id": sessionId } : {}),
  });

  const postJsonRpc = async (
    payload: Record<string, unknown>,
    opts: { readonly includeSession: boolean; readonly expectResponse: boolean },
  ): Promise<{ readonly status: number; readonly rpc: JsonRpcResponse | null }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: buildHeaders(opts.includeSession),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const nextSession = response.headers.get("mcp-session-id");
      if (nextSession && nextSession.trim().length > 0) {
        sessionId = nextSession.trim();
      }
      if (!opts.expectResponse) {
        await response.arrayBuffer();
        return { status: response.status, rpc: null };
      }
      if (response.status === 404 || response.status === 401 || response.status === 403) {
        const bodyText = await response.text().catch(() => "");
        throw Object.assign(
          new Error(`MCP HTTP ${response.status}${bodyText ? `: ${bodyText}` : ""}`),
          { httpStatus: response.status },
        );
      }
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`MCP HTTP ${response.status}: ${text.slice(0, 400)}`);
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("text/event-stream")) {
        const id = payload.id as number | string;
        const parsed = parseSseJsonRpcMessages(text, id);
        if (!parsed) {
          throw new Error(`MCP SSE response did not contain matching JSON-RPC id ${String(id)}.`);
        }
        return { status: response.status, rpc: parsed };
      }
      const parsed = text.trim() ? (JSON.parse(text) as JsonRpcResponse) : null;
      return { status: response.status, rpc: parsed };
    } finally {
      clearTimeout(timer);
    }
  };

  const performInitialize = async (): Promise<void> => {
    if (closed) {
      throw new Error("MCP client is closed.");
    }
    sessionId = null;
    initialized = false;
    const initId = nextId++;
    const { rpc } = await postJsonRpc(
      {
        jsonrpc: "2.0",
        id: initId,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "quixotic-plugin-host", version: "1.0.0" },
        },
      },
      { includeSession: false, expectResponse: true },
    );
    if (rpc?.error) {
      throw new Error(
        `MCP initialize failed (${rpc.error.code ?? "unknown"}): ${rpc.error.message ?? "unknown error"}`,
      );
    }
    await postJsonRpc(
      {
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      },
      { includeSession: true, expectResponse: false },
    );
    initialized = true;
  };

  const ensureInitialized = async (): Promise<void> => {
    if (initialized) return;
    if (!initPromise) {
      initPromise = performInitialize().finally(() => {
        initPromise = null;
      });
    }
    await initPromise;
  };

  const request = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    await ensureInitialized();
    const attempt = async (): Promise<unknown> => {
      const id = nextId++;
      const { rpc } = await postJsonRpc(
        {
          jsonrpc: "2.0",
          id,
          method,
          params,
        },
        { includeSession: true, expectResponse: true },
      );
      if (rpc?.error) {
        throw new Error(
          `MCP ${method} failed (${rpc.error.code ?? "unknown"}): ${rpc.error.message ?? "unknown error"}`,
        );
      }
      return rpc?.result;
    };

    try {
      return await attempt();
    } catch (error) {
      const status = (error as { readonly httpStatus?: number } | undefined)?.httpStatus;
      // Session expiration or sidecar restart invalidates Mcp-Session-Id cleanly with 404 or transport failure.
      const shouldReinit = status === 404 || status === undefined;
      if (
        shouldReinit &&
        !closed &&
        error instanceof Error &&
        !error.message.includes("failed (")
      ) {
        initialized = false;
        sessionId = null;
        await ensureInitialized();
        return await attempt();
      }
      throw error;
    }
  };

  return {
    initialize: ensureInitialized,
    listTools: async () => {
      const tools: Array<PluginMcpToolDefinition> = [];
      let cursor: string | undefined;
      do {
        const res = await request("tools/list", cursor ? { cursor } : {});
        for (const item of normalizeToolsList(res)) {
          tools.push(item);
        }
        const nextCursor =
          res && typeof res === "object"
            ? (res as { readonly nextCursor?: unknown }).nextCursor
            : undefined;
        cursor = typeof nextCursor === "string" && nextCursor.length > 0 ? nextCursor : undefined;
      } while (cursor);
      return tools;
    },
    callTool: async (name, args) => {
      const res = await request("tools/call", { name, arguments: args });
      return normalizeToolCallResult(res);
    },
    readResource: async (uri) => {
      const res = await request("resources/read", { uri });
      const contents =
        res && typeof res === "object"
          ? (res as { readonly contents?: unknown }).contents
          : undefined;
      if (Array.isArray(contents)) {
        const first = contents[0] as
          | { readonly text?: unknown; readonly mimeType?: unknown }
          | undefined;
        if (first) {
          return {
            ...(typeof first.text === "string" ? { text: first.text } : {}),
            ...(typeof first.mimeType === "string" ? { mimeType: first.mimeType } : {}),
          };
        }
      }
      return {};
    },
    close: async () => {
      closed = true;
      if (sessionId) {
        const currentSession = sessionId;
        sessionId = null;
        await fetch(url, {
          method: "DELETE",
          headers: {
            ...options.headers,
            ...(options.bearerToken ? { authorization: `Bearer ${options.bearerToken}` } : {}),
            "mcp-session-id": currentSession,
          },
        }).catch(() => undefined);
      }
      initialized = false;
    },
  };
}

function createStdioMcpClient(options: PluginMcpClientOptions): PluginMcpClientHandle {
  const command = options.command?.trim() ?? "";
  if (!command) {
    throw new Error("Stdio MCP client requires a command.");
  }
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const child = NodeChildProcess.spawn(command, [...(options.args ?? [])], {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  let nextId = 1;
  let initialized = false;
  let closed = false;
  let stdoutBuffer = "";
  const pending = new Map<
    number | string,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (reason: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const rejectAllPending = (reason: Error) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      pending.delete(id);
    }
  };

  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdoutBuffer += String(chunk);
    for (;;) {
      const newlineIndex = stdoutBuffer.indexOf("\n");
      if (newlineIndex === -1) break;
      const line = stdoutBuffer.slice(0, newlineIndex).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (!line) continue;
      let parsed: JsonRpcResponse;
      try {
        parsed = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      if (parsed.id === undefined || parsed.id === null) continue;
      const entry = pending.get(parsed.id);
      if (!entry) continue;
      pending.delete(parsed.id);
      clearTimeout(entry.timer);
      if (parsed.error) {
        entry.reject(
          new Error(
            `MCP stdio error (${parsed.error.code ?? "unknown"}): ${parsed.error.message ?? "unknown error"}`,
          ),
        );
      } else {
        entry.resolve(parsed.result);
      }
    }
  });

  child.once("error", (err) => {
    rejectAllPending(new Error(`Stdio MCP process error: ${err.message}`));
  });
  child.once("exit", (code, signal) => {
    rejectAllPending(
      new Error(`Stdio MCP process exited (code=${code ?? "null"}, signal=${signal ?? "null"}).`),
    );
  });

  const sendRpc = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (closed || !child.stdin || child.exitCode !== null) {
      return Promise.reject(new Error("Stdio MCP client is not running."));
    }
    const id = nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Stdio MCP request '${method}' timed out after ${requestTimeoutMs}ms.`));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };

  const ensureInitialized = async (): Promise<void> => {
    if (initialized) return;
    await sendRpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "quixotic-plugin-host", version: "1.0.0" },
    });
    if (child.stdin && child.exitCode === null) {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
      );
    }
    initialized = true;
  };

  return {
    initialize: ensureInitialized,
    listTools: async () => {
      await ensureInitialized();
      const res = await sendRpc("tools/list", {});
      return normalizeToolsList(res);
    },
    callTool: async (name, args) => {
      await ensureInitialized();
      const res = await sendRpc("tools/call", { name, arguments: args });
      return normalizeToolCallResult(res);
    },
    readResource: async (uri) => {
      await ensureInitialized();
      const res = await sendRpc("resources/read", { uri });
      const contents =
        res && typeof res === "object"
          ? (res as { readonly contents?: unknown }).contents
          : undefined;
      if (Array.isArray(contents)) {
        const first = contents[0] as
          | { readonly text?: unknown; readonly mimeType?: unknown }
          | undefined;
        if (first) {
          return {
            ...(typeof first.text === "string" ? { text: first.text } : {}),
            ...(typeof first.mimeType === "string" ? { mimeType: first.mimeType } : {}),
          };
        }
      }
      return {};
    },
    close: async () => {
      closed = true;
      rejectAllPending(new Error("Stdio MCP client closed."));
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
    },
  };
}

export async function createPluginMcpClient(
  options: PluginMcpClientOptions,
): Promise<PluginMcpClientHandle> {
  const client =
    options.transport === "stdio" ? createStdioMcpClient(options) : createHttpMcpClient(options);
  await client.initialize();
  return client;
}
