import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const TOOL_PREFIX = "fast_";
const VENDOR_SCRIPT_REL = ["vendor", "mcp-server.mjs"];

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

async function isExecutableFile(filePath) {
  try {
    await NodeFSP.access(filePath, NodeFS.constants.X_OK);
    const stat = await NodeFSP.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function resolveNodeBinary(configuredPath) {
  const candidates = [];
  if (typeof configuredPath === "string" && configuredPath.trim().length > 0) {
    candidates.push(configuredPath.trim());
  }

  const execBase = NodePath.basename(process.execPath).toLowerCase();
  if (execBase === "node" || execBase === "node.exe") {
    candidates.push(process.execPath);
  }

  const isWindows = NodePath.sep === "\\";
  const homeDir = NodeOS.homedir();
  if (isWindows) {
    candidates.push(
      NodePath.join(homeDir, ".local", "share", "vite-plus", "bin", "node.exe"),
      "C:\\Program Files\\nodejs\\node.exe",
    );
  } else {
    candidates.push(
      NodePath.join(homeDir, ".local", "share", "vite-plus", "bin", "node"),
      "/usr/local/bin/node",
      "/usr/bin/node",
    );
  }

  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }

  try {
    const cmd = isWindows ? "where" : "which";
    const { stdout } = await execFileAsync(cmd, ["node"], { timeout: 5_000 });
    const first = stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find(Boolean);
    if (first && (await isExecutableFile(first))) {
      return first;
    }
  } catch {
    // Fall through to helpful error below.
  }

  throw new Error(
    "Could not find a Node.js binary to launch agy-fast. Install Node.js or set 'nodeBinaryPath'.",
  );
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

  const serverScript = NodePath.join(ctx.pluginDir, ...VENDOR_SCRIPT_REL);
  if (!NodeFS.existsSync(serverScript)) {
    throw new Error(`Missing vendored agy-fast server at '${serverScript}'.`);
  }

  const nodeBinary = await resolveNodeBinary(config.nodeBinaryPath);
  const rawTimeoutSec =
    typeof config.requestTimeoutSec === "number" && Number.isFinite(config.requestTimeoutSec)
      ? config.requestTimeoutSec
      : 90;
  const requestTimeoutMs = Math.max(10, Math.min(600, Math.round(rawTimeoutSec))) * 1_000;

  const client = await ctx.createMcpClient({
    transport: "stdio",
    command: nodeBinary,
    args: [serverScript],
    cwd: ctx.pluginDir,
    requestTimeoutMs,
  });
  activeClient = client;

  const tools = await client.listTools();
  for (const tool of tools) {
    const exposedName = `${TOOL_PREFIX}${tool.name}`;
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
    runtimeVersion: "agy-fast 0.3.4",
    summary: {
      en: `Ready (${tools.length} local batch tools)`,
      zh: `就绪（${tools.length} 个本地批量工具）`,
    },
    details: {
      nodeBinary,
      toolCount: tools.length,
      tools: registeredToolNames,
      localOnly: true,
    },
  });

  return {
    ok: true,
    nodeBinary,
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
        message: `agy-fast restarted (${result.toolCount} tools).`,
        ...result,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.setStatus({
        state: "error",
        lastError: message,
        summary: {
          en: "Failed to start agy-fast",
          zh: "agy-fast 启动失败",
        },
      });
      return { ok: false, error: message };
    }
  });

  await connectAndRegister(ctx, ctx.config);
}

export async function stop(ctx) {
  await teardownRuntime(ctx);
}
