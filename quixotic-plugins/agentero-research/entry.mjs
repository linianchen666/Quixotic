import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const TOOL_PREFIX = "research_";
const MIME_BY_EXT = {
  ".pdf": "application/pdf",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".csv": "text/csv; charset=utf-8",
};

let activeSidecar = null;
let activeClient = null;
let activeBinaryPath = null;
let activeBinaryVersion = null;
let activeVaultPath = "";
let registeredToolNames = [];

async function isExecutableFile(filePath) {
  try {
    await NodeFSP.access(filePath, NodeFS.constants.X_OK);
    const stat = await NodeFSP.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function resolveAgenteroBinary(configuredPath) {
  const candidates = [];
  if (typeof configuredPath === "string" && configuredPath.trim().length > 0) {
    candidates.push(configuredPath.trim());
  }
  const homeDir = NodeOS.homedir();
  const isWindows = NodePath.sep === "\\";
  candidates.push(
    NodePath.join(homeDir, ".local", "bin", isWindows ? "agentero.exe" : "agentero"),
    "/usr/local/bin/agentero",
  );

  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }

  try {
    const cmd = isWindows ? "where" : "which";
    const { stdout } = await execFileAsync(cmd, ["agentero"], { timeout: 5_000 });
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
    "Could not find executable 'agentero'. Install agentero-cli or set 'agenteroBinaryPath'.",
  );
}

async function readBinaryVersion(binaryPath) {
  const { stdout } = await execFileAsync(binaryPath, ["--version"], { timeout: 5_000 });
  return stdout.trim() || "agentero";
}

async function ensureVaultInitialized(binaryPath, vaultPath) {
  await NodeFSP.mkdir(vaultPath, { recursive: true });
  const catalogMarker = NodePath.join(vaultPath, ".agentero");
  if (!NodeFS.existsSync(catalogMarker)) {
    await execFileAsync(binaryPath, ["vault", "create", "--no-input", "--json", vaultPath], {
      timeout: 15_000,
    });
  }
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

  const sidecar = activeSidecar;
  activeSidecar = null;
  if (sidecar) {
    await sidecar.stop().catch(() => undefined);
  }
}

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
      out.anyOf = value.map((branch) => sanitizeToolInputSchema(branch, false));
      continue;
    }
    if (
      key === "additionalProperties" &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      out.additionalProperties = sanitizeToolInputSchema(value, false);
      continue;
    }
    out[key] = value;
  }
  if (isRoot) {
    out.type = "object";
    if (!out.properties || typeof out.properties !== "object") {
      out.properties = {};
    }
  } else if (out.type === "object" && (!out.properties || typeof out.properties !== "object")) {
    out.properties = {};
  }
  return out;
}

async function registerClientTools(ctx, client) {
  for (const name of registeredToolNames) {
    ctx.unregisterMcpTool(name);
  }
  registeredToolNames = [];

  const guideName = `${TOOL_PREFIX}guide`;
  ctx.registerMcpTool(
    {
      name: guideName,
      description:
        "[Agentero research vault] Read the Agentero research workflow guide covering literature search, papers, PDF reading, citations, notes, annotations, arXiv/DOI import, tables, and vault operations.",
      inputSchema: { type: "object", properties: {} },
      annotations: {
        title: "Agentero Research Guide",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const resource = await client.readResource("agentero://guide");
      const text = resource.text ?? "Agentero guide is unavailable.";
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          uri: "agentero://guide",
          mimeType: resource.mimeType ?? "text/markdown",
          text,
        },
      };
    },
  );
  registeredToolNames.push(guideName);

  const upstreamTools = await client.listTools();
  for (const tool of upstreamTools) {
    const exposedName = `${TOOL_PREFIX}${tool.name}`;
    ctx.registerMcpTool(
      {
        name: exposedName,
        description: `[Agentero research vault] ${tool.description || tool.name}`,
        inputSchema: sanitizeToolInputSchema(
          tool.inputSchema ?? { type: "object", properties: {} },
        ),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      },
      async (args) => client.callTool(tool.name, args),
    );
    registeredToolNames.push(exposedName);
  }
  return registeredToolNames.length;
}

async function resolveVaultFileSafe(vaultPath, rawRelativePath) {
  if (typeof rawRelativePath !== "string" || rawRelativePath.trim().length === 0) {
    return { status: 400, error: "Missing required 'path' query parameter." };
  }
  const normalizedRel = rawRelativePath.trim().replaceAll("\\", "/");
  if (
    normalizedRel.includes("\0") ||
    normalizedRel.startsWith("/") ||
    /^[A-Za-z]:/u.test(normalizedRel)
  ) {
    return { status: 403, error: "Invalid vault-relative path." };
  }
  const vaultReal = await NodeFSP.realpath(vaultPath);
  const candidate = NodePath.resolve(vaultReal, normalizedRel);
  const vaultRealWithSep = vaultReal.endsWith(NodePath.sep)
    ? vaultReal
    : `${vaultReal}${NodePath.sep}`;
  if (!candidate.startsWith(vaultRealWithSep)) {
    return { status: 403, error: "Path escapes the configured research vault." };
  }
  const relFromReal = candidate.slice(vaultRealWithSep.length);
  const segments = relFromReal.split(NodePath.sep).filter(Boolean);
  if (segments.some((seg) => seg === ".agentero" || seg.startsWith("."))) {
    return { status: 403, error: "Access to internal vault metadata files is forbidden." };
  }

  let candidateReal;
  try {
    candidateReal = await NodeFSP.realpath(candidate);
  } catch {
    return { status: 404, error: "Vault file not found." };
  }
  if (!candidateReal.startsWith(vaultRealWithSep)) {
    return { status: 403, error: "Resolved symlink escapes the configured research vault." };
  }
  const realSegments = candidateReal
    .slice(vaultRealWithSep.length)
    .split(NodePath.sep)
    .filter(Boolean);
  if (realSegments.some((seg) => seg === ".agentero" || seg.startsWith("."))) {
    return { status: 403, error: "Access to internal vault metadata files is forbidden." };
  }

  const stat = await NodeFSP.stat(candidateReal).catch(() => null);
  if (!stat || !stat.isFile()) {
    return { status: 404, error: "Requested target is not a regular file." };
  }
  return { status: 200, filePath: candidateReal };
}

function registerRoutesAndActions(ctx) {
  ctx.registerRoute("GET", "/file", async (req) => {
    if (!activeVaultPath) {
      return {
        status: 409,
        headers: { "content-type": "text/plain; charset=utf-8" },
        body: "Research vault path is not configured.",
      };
    }
    const check = await resolveVaultFileSafe(activeVaultPath, req.query?.path);
    if (check.status !== 200) {
      return {
        status: check.status,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        body: check.error,
      };
    }
    const bytes = await NodeFSP.readFile(check.filePath);
    const ext = NodePath.extname(check.filePath).toLowerCase();
    const contentType = MIME_BY_EXT[ext] ?? "application/octet-stream";
    return {
      status: 200,
      headers: {
        "content-type": contentType,
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      },
      body: new Uint8Array(bytes),
    };
  });

  ctx.registerAction("testConnection", async () => {
    if (!activeVaultPath) {
      return {
        ok: false,
        message: "Vault path is not configured.",
      };
    }
    if (!activeClient) {
      throw new Error("Agentero MCP client is not connected.");
    }
    const count = await registerClientTools(ctx, activeClient);
    const vaults = await activeClient.callTool("vault_list", {});
    ctx.setStatus({
      state: "running",
      runtimeVersion: activeBinaryVersion,
      summary: {
        en: `Connected (${count} tools)`,
        zh: `已连接（${count} 个工具）`,
      },
    });
    return {
      ok: true,
      toolCount: count,
      vaultPath: activeVaultPath,
      vaults: vaults.structuredContent ?? null,
      message: `Connected to ${activeBinaryVersion ?? "agentero"} (${count} tools).`,
    };
  });

  ctx.registerAction("inspectVault", async () => {
    if (!activeVaultPath) {
      return {
        ok: false,
        message: "Vault path is not configured.",
      };
    }
    let paperCount = null;
    if (activeClient) {
      const listRes = await activeClient.callTool("paper_list", {});
      const items = listRes.structuredContent?.items;
      if (Array.isArray(items)) {
        paperCount = items.length;
      }
    }
    return {
      ok: true,
      vaultPath: activeVaultPath,
      binaryPath: activeBinaryPath,
      binaryVersion: activeBinaryVersion,
      toolCount: registeredToolNames.length,
      paperCount,
      message:
        paperCount === null
          ? `Vault: ${activeVaultPath} (${registeredToolNames.length} tools)`
          : `Vault: ${activeVaultPath} | ${paperCount} papers | ${registeredToolNames.length} tools`,
    };
  });
}

async function bootOrConfigure(ctx) {
  await teardownRuntime(ctx);
  registerRoutesAndActions(ctx);

  const cfg = ctx.config ?? {};
  const rawVaultPath = typeof cfg.vaultPath === "string" ? cfg.vaultPath.trim() : "";
  const rawBinaryPath =
    typeof cfg.agenteroBinaryPath === "string" ? cfg.agenteroBinaryPath.trim() : "";
  const binaryPath = await resolveAgenteroBinary(rawBinaryPath);
  const binaryVersion = await readBinaryVersion(binaryPath);
  activeBinaryPath = binaryPath;
  activeBinaryVersion = binaryVersion;

  if (!rawVaultPath) {
    activeVaultPath = "";
    ctx.setStatus({
      state: "running",
      runtimeVersion: binaryVersion,
      lastError: null,
      summary: {
        en: "Vault path not configured",
        zh: "尚未配置主文献库路径",
      },
    });
    return;
  }

  const vaultPath = NodePath.resolve(rawVaultPath);
  await ensureVaultInitialized(binaryPath, vaultPath);
  activeVaultPath = vaultPath;

  const allowFullText = cfg.allowFullText !== false;
  const allowWrite = cfg.allowWrite !== false;
  const allowOnline = cfg.allowOnline !== false;

  const token = NodeCrypto.randomBytes(32).toString("hex");
  const args = [
    "mcp",
    "serve",
    "--vault",
    vaultPath,
    "--transport",
    "http",
    "--listen",
    "127.0.0.1:0",
    "--token-input",
    "-",
    "--no-input",
    ...(allowFullText ? ["--allow", "full-text"] : []),
    ...(allowWrite ? ["--allow", "write"] : []),
    ...(allowOnline ? ["--allow", "online"] : []),
  ];

  const sidecar = await ctx.spawnSidecar({
    command: binaryPath,
    args,
    cwd: vaultPath,
    stdinText: `${token}\n`,
    readyPattern: /MCP listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)/u,
    startupTimeoutMs: 15_000,
    restartOnCrash: true,
    onCrash: (info) => {
      ctx.setStatus({
        state: "error",
        lastError: `agentero sidecar exited (code=${info.code ?? "null"}, signal=${info.signal ?? "null"})`,
      });
    },
    onRestart: async (info) => {
      const nextUrl = info.readyMatch?.[1];
      if (!nextUrl) return;
      const stale = activeClient;
      activeClient = null;
      if (stale) {
        await stale.close().catch(() => undefined);
      }
      const nextClient = await ctx.createMcpClient({
        transport: "http",
        url: nextUrl,
        bearerToken: token,
      });
      activeClient = nextClient;
      const nextCount = await registerClientTools(ctx, nextClient);
      ctx.setStatus({
        state: "running",
        runtimeVersion: binaryVersion,
        lastError: null,
        summary: {
          en: `Connected (${nextCount} tools)`,
          zh: `已连接（${nextCount} 个工具）`,
        },
        details: {
          vaultPath,
          binaryPath,
        },
      });
    },
  });
  activeSidecar = sidecar;

  const boundUrl = sidecar.readyMatch?.[1];
  if (!boundUrl) {
    throw new Error("agentero sidecar did not report its listening HTTP URL.");
  }

  const client = await ctx.createMcpClient({
    transport: "http",
    url: boundUrl,
    bearerToken: token,
  });
  activeClient = client;

  const toolCount = await registerClientTools(ctx, client);
  ctx.setStatus({
    state: "running",
    runtimeVersion: binaryVersion,
    lastError: null,
    summary: {
      en: `Connected (${toolCount} tools)`,
      zh: `已连接（${toolCount} 个工具）`,
    },
    details: {
      vaultPath,
      binaryPath,
    },
  });
}

export default {
  async start(ctx) {
    await bootOrConfigure(ctx);
  },
  async onConfigChange(_nextConfig, ctx) {
    await bootOrConfigure(ctx);
  },
  async stop() {
    await teardownRuntime(null);
  },
};
