const TOOL_PREFIX = "context7_";
const DEFAULT_ENDPOINT_URL = "https://mcp.context7.com/mcp";

let activeClient = null;
let registeredToolNames = [];

const UNSUPPORTED_SCHEMA_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$comment",
  "allOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "dependencies",
  "propertyNames",
  "patternProperties",
  "unevaluatedProperties",
  "minProperties",
  "maxProperties",
  "uniqueItems",
]);

function sanitizeToolInputSchema(schema, isRoot = true) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return isRoot ? { type: "object", properties: {} } : schema;
  }
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED_SCHEMA_KEYWORDS.has(key)) continue;
    if (isRoot && key === "anyOf") continue;
    if (key === "additionalProperties" && value === true) continue;
    if (key === "enum" && Array.isArray(value) && value.some((item) => typeof item !== "string")) {
      continue;
    }
    if (key === "const") {
      if (typeof value === "string") {
        out.type = out.type ?? "string";
        out.enum = [value];
      }
      continue;
    }
    if (key === "type" && Array.isArray(value)) {
      const types = value.filter((item) => typeof item === "string");
      const nonNull = types.filter((item) => item !== "null");
      if (nonNull.length === 1) {
        out.type = nonNull[0];
      } else if (types.length > 1) {
        out.anyOf = types.map((item) => ({ type: item }));
      }
      continue;
    }
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      const nextProps = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        nextProps[propName] = sanitizeToolInputSchema(propSchema, false);
      }
      out.properties = nextProps;
      continue;
    }
    if (key === "items") {
      out.items = Array.isArray(value)
        ? value.map((item) => sanitizeToolInputSchema(item, false))
        : sanitizeToolInputSchema(value, false);
      continue;
    }
    if (key === "anyOf" && Array.isArray(value)) {
      out.anyOf = value.map((item) => sanitizeToolInputSchema(item, false));
      continue;
    }
    out[key] = value;
  }
  if (isRoot) {
    out.type = "object";
    if (!out.properties || typeof out.properties !== "object") {
      out.properties = {};
    }
  }
  return out;
}

function normalizeExposedToolName(remoteName) {
  const safe = String(remoteName)
    .trim()
    .replace(/[^A-Za-z0-9_]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return `${TOOL_PREFIX}${safe}`;
}

async function teardownRuntime(ctx) {
  if (ctx) {
    for (const name of registeredToolNames) {
      ctx.unregisterMcpTool(name);
    }
  }
  registeredToolNames = [];

  const client = activeClient;
  activeClient = null;
  if (client) {
    await client.close().catch(() => undefined);
  }
}

async function connectAndRegister(ctx, config) {
  await teardownRuntime(ctx);

  const rawUrl = typeof config.endpointUrl === "string" ? config.endpointUrl.trim() : "";
  const endpointUrl = rawUrl.length > 0 ? rawUrl : DEFAULT_ENDPOINT_URL;
  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";

  const client = await ctx.createMcpClient({
    transport: "http",
    url: endpointUrl,
    ...(apiKey ? { headers: { CONTEXT7_API_KEY: apiKey } } : {}),
    requestTimeoutMs: 30_000,
  });
  activeClient = client;

  const tools = await client.listTools();
  for (const tool of tools) {
    const exposedName = normalizeExposedToolName(tool.name);
    registeredToolNames.push(exposedName);
    ctx.registerMcpTool(
      {
        ...tool,
        name: exposedName,
        inputSchema: sanitizeToolInputSchema(tool.inputSchema, true),
      },
      async (args) => client.callTool(tool.name, args),
    );
  }

  ctx.setStatus({
    state: "running",
    runtimeVersion: apiKey ? "Context7 MCP (API key)" : "Context7 MCP (free tier)",
    summary: {
      en: `Connected (${tools.length} docs tools)`,
      zh: `已连接（${tools.length} 个文档工具）`,
    },
    details: {
      endpointUrl,
      authenticated: Boolean(apiKey),
      toolCount: tools.length,
      tools: registeredToolNames,
    },
  });

  return {
    ok: true,
    endpointUrl,
    toolCount: tools.length,
    tools: registeredToolNames,
  };
}

export async function start(ctx) {
  ctx.registerAction("testConnection", async () => {
    try {
      const result = await connectAndRegister(ctx, ctx.config);
      return {
        ok: true,
        message: `Connected to Context7 (${result.toolCount} tools).`,
        ...result,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.setStatus({
        state: "error",
        lastError: message,
        summary: {
          en: "Context7 connection failed",
          zh: "Context7 连接失败",
        },
      });
      return { ok: false, error: message };
    }
  });

  try {
    await connectAndRegister(ctx, ctx.config);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.logger.warn("Context7 initial connection failed; click Test connection to retry.", message);
    ctx.setStatus({
      state: "error",
      lastError: message,
      summary: {
        en: "Offline — click Test connection to retry",
        zh: "离线 — 点击“测试连接”重试",
      },
    });
  }
}

export async function stop(ctx) {
  await teardownRuntime(ctx);
}
