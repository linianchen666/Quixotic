// @effect-diagnostics nodeBuiltinImport:off -- Runtime plugin discovery, archive extraction, atomic config persistence, and dynamic ESM imports require Node filesystem and module APIs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import yauzl from "yauzl";

import * as ServerConfig from "../config.ts";
import { createPluginMcpClient } from "./PluginMcpClient.ts";
import { spawnSupervisedSidecar } from "./PluginProcessHelper.ts";
import {
  PLUGIN_API_VERSION,
  PLUGIN_ID_PATTERN,
  PluginHostConfig,
  PluginManifest,
  redactPluginConfig,
  validateAndApplyConfigDefaults,
  type LocalizedText,
  type PluginContext,
  type PluginExposedToolEntry,
  type PluginHostConfig as PluginHostConfigType,
  type PluginLifecycleState,
  type PluginLogger,
  type PluginManifest as PluginManifestType,
  type PluginMcpClientHandle,
  type PluginMcpToolDefinition,
  type PluginModule,
  type PluginRouteRequest,
  type PluginRouteResponse,
  type PluginRuntimeSnapshot,
  type PluginSidecarHandle,
  type PluginStatusPatch,
  type PluginToolCallResult,
} from "./contract.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const decodeManifest = Schema.decodeUnknownSync(PluginManifest);
const decodeHostConfig = Schema.decodeUnknownSync(PluginHostConfig);

const HOST_CONFIG_FILENAME = "host-config.json";
const PLUGIN_MANIFEST_FILENAME = "plugin.json";
const PLUGIN_CONFIG_FILENAME = "config.json";
const PLUGIN_DATA_DIRNAME = "_data";
const MAX_INSTALL_BYTES = 50 * 1024 * 1024;
const INSTALL_TIMEOUT_MS = 30_000;

export class PluginHostError extends Schema.TaggedError<PluginHostError>()("PluginHostError", {
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
}) {
  override get message(): string {
    return super.message;
  }
}

const isPluginHostError = Schema.is(PluginHostError);

interface RegisteredToolRecord {
  readonly definition: PluginMcpToolDefinition;
  readonly handler: (args: Record<string, unknown>) => Promise<PluginToolCallResult>;
}

interface RegisteredRouteRecord {
  readonly method: string;
  readonly subpath: string;
  readonly handler: (request: PluginRouteRequest) => Promise<PluginRouteResponse>;
}

interface PluginEntryRecord {
  id: string;
  pluginDir: string;
  manifest: PluginManifestType | null;
  enabled: boolean;
  meshShare: boolean;
  state: PluginLifecycleState;
  summary: LocalizedText | null;
  runtimeVersion: string | null;
  lastError: string | null;
  details: Record<string, unknown>;
  config: Record<string, unknown>;
  moduleInstance: PluginModule | null;
  mcpClient: PluginMcpClientHandle | null;
  sidecars: Set<PluginSidecarHandle>;
  tools: Map<string, RegisteredToolRecord>;
  routes: Map<string, RegisteredRouteRecord>;
  actions: Map<string, (payload: Record<string, unknown>) => Promise<Record<string, unknown>>>;
  loadedAt: string | null;
  generation: number;
}

function defaultHostConfig(): PluginHostConfigType {
  return {
    meshFederationEnabled: true,
    enabledPlugins: {},
    meshShareOverrides: {},
    disabledFederatedPlugins: {},
  };
}

async function writeFileAtomic(targetPath: string, contents: string, mode = 0o600): Promise<void> {
  const dir = NodePath.dirname(targetPath);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tempPath = NodePath.join(
    dir,
    `.tmp-${NodePath.basename(targetPath)}-${NodeCrypto.randomUUID()}`,
  );
  await NodeFSP.writeFile(tempPath, contents, { encoding: "utf8", mode });
  await NodeFSP.chmod(tempPath, mode).catch(() => undefined);
  await NodeFSP.rename(tempPath, targetPath);
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = NodePath.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !NodePath.isAbsolute(rel);
}

function sanitizeRouteSubpath(subpath: string): string {
  const withSlash = subpath.startsWith("/") ? subpath : `/${subpath}`;
  return withSlash.length > 1 ? withSlash.replace(/\/+$/u, "") : withSlash;
}

function interpolateTemplate(raw: string, config: Readonly<Record<string, unknown>>): string {
  return raw.replace(/\$\{config\.([A-Za-z0-9_.-]+)\}/gu, (_match, key: string) => {
    const val = config[key];
    return val === undefined || val === null ? "" : String(val);
  });
}

function buildFallbackManifest(pluginId: string): PluginManifestType {
  return {
    id: PLUGIN_ID_PATTERN.test(pluginId) ? pluginId : "invalid-plugin",
    version: "0.0.0",
    apiVersion: PLUGIN_API_VERSION,
    type: "module",
    displayName: pluginId,
  };
}

async function assertNoEscapingSymlinks(rootDir: string): Promise<void> {
  const realRoot = await NodeFSP.realpath(rootDir);
  const stack: Array<string> = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = await NodeFSP.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = NodePath.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        const resolved = await NodeFSP.realpath(fullPath).catch(() => null);
        if (
          resolved === null ||
          (!isWithinDirectory(realRoot, resolved) && resolved !== realRoot)
        ) {
          throw new Error(`Unsafe symlink detected in plugin package: ${entry.name}`);
        }
      } else if (entry.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}

async function copyDirectoryWithoutConfig(sourceDir: string, destDir: string): Promise<void> {
  const realSource = await NodeFSP.realpath(sourceDir);
  await assertNoEscapingSymlinks(realSource);
  const copyRecursive = async (src: string, dst: string, depth: number) => {
    await NodeFSP.mkdir(dst, { recursive: true });
    const entries = await NodeFSP.readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      if (depth === 0 && (entry.name === PLUGIN_CONFIG_FILENAME || entry.name === ".git")) {
        continue;
      }
      const srcPath = NodePath.join(src, entry.name);
      const dstPath = NodePath.join(dst, entry.name);
      if (entry.isDirectory()) {
        await copyRecursive(srcPath, dstPath, depth + 1);
      } else if (entry.isFile()) {
        await NodeFSP.copyFile(srcPath, dstPath);
      }
    }
  };
  await copyRecursive(realSource, destDir, 0);
}

function validateArchiveEntryPath(entryName: string): string {
  const normalized = entryName.replaceAll("\\", "/");
  if (
    !normalized ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:/u.test(normalized)
  ) {
    throw new Error(`Unsafe archive path '${entryName}'.`);
  }
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.some((s) => s === "..")) {
    throw new Error(`Path traversal segment in archive entry '${entryName}'.`);
  }
  return segments.join("/");
}

async function extractZipArchive(archivePath: string, destDir: string): Promise<void> {
  const zipfile = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.open(archivePath, { lazyEntries: true }, (err, file) => {
      if (err || !file) {
        reject(err ?? new Error("Failed to open zip archive."));
      } else {
        resolve(file);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    let failed = false;
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      try {
        zipfile.close();
      } catch {
        // Already closed.
      }
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    zipfile.on("error", fail);
    zipfile.on("end", () => {
      if (!failed) resolve();
    });
    zipfile.on("entry", (entry: yauzl.Entry) => {
      if (failed) return;
      let cleanRel: string;
      try {
        cleanRel = validateArchiveEntryPath(entry.fileName);
      } catch (err) {
        fail(err);
        return;
      }
      // Reject UNIX symlink external file attributes (0120000 << 16).
      const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (unixType === 0o120000) {
        fail(new Error(`Refusing symlink entry in zip archive: ${entry.fileName}`));
        return;
      }
      if (!cleanRel) {
        zipfile.readEntry();
        return;
      }
      const targetPath = NodePath.resolve(destDir, cleanRel);
      if (!isWithinDirectory(destDir, targetPath)) {
        fail(new Error(`Zip entry escapes target directory: ${entry.fileName}`));
        return;
      }
      if (/\/$/u.test(entry.fileName)) {
        void NodeFSP.mkdir(targetPath, { recursive: true })
          .then(() => zipfile.readEntry())
          .catch(fail);
        return;
      }
      zipfile.openReadStream(entry, (err, readStream) => {
        if (err || !readStream) {
          fail(err ?? new Error(`Could not open zip entry '${entry.fileName}'.`));
          return;
        }
        void NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true })
          .then(() => {
            const writeStream = NodeFS.createWriteStream(targetPath);
            readStream.on("error", fail);
            writeStream.on("error", fail);
            writeStream.on("finish", () => zipfile.readEntry());
            readStream.pipe(writeStream);
          })
          .catch(fail);
      });
    });

    zipfile.readEntry();
  });
}

async function extractTarGzArchive(archivePath: string, destDir: string): Promise<void> {
  const { stdout } = await execFileAsync("tar", ["-tzf", archivePath], {
    maxBuffer: 10 * 1024 * 1024,
  });
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    validateArchiveEntryPath(trimmed);
  }
  await execFileAsync("tar", ["-xzf", archivePath, "-C", destDir]);
  await assertNoEscapingSymlinks(destDir);
}

async function resolveExtractedPluginRoot(stagingDir: string): Promise<string> {
  const directManifest = NodePath.join(stagingDir, PLUGIN_MANIFEST_FILENAME);
  if (NodeFS.existsSync(directManifest)) {
    return stagingDir;
  }
  const entries = await NodeFSP.readdir(stagingDir, { withFileTypes: true });
  const subdirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith("."));
  if (subdirs.length === 1) {
    const nestedRoot = NodePath.join(stagingDir, subdirs[0]!.name);
    if (NodeFS.existsSync(NodePath.join(nestedRoot, PLUGIN_MANIFEST_FILENAME))) {
      return nestedRoot;
    }
  }
  throw new Error(`Archive does not contain a top-level ${PLUGIN_MANIFEST_FILENAME}.`);
}

function makeScopedLogger(pluginId: string): PluginLogger {
  return {
    info: (message, meta) => {
      // @effect-diagnostics-next-line globalConsole:off -- Synchronous PluginLogger bridge exposed to dependency-free ESM plugins.
      console.info(`[plugin:${pluginId}] ${message}`, meta ?? "");
    },
    warn: (message, meta) => {
      // @effect-diagnostics-next-line globalConsole:off -- Synchronous PluginLogger bridge exposed to dependency-free ESM plugins.
      console.warn(`[plugin:${pluginId}] ${message}`, meta ?? "");
    },
    error: (message, meta) => {
      // @effect-diagnostics-next-line globalConsole:off -- Synchronous PluginLogger bridge exposed to dependency-free ESM plugins.
      console.error(`[plugin:${pluginId}] ${message}`, meta ?? "");
    },
  };
}

export class PluginHost extends Context.Service<
  PluginHost,
  {
    readonly getPluginsDir: () => string;
    readonly listPlugins: () => Effect.Effect<ReadonlyArray<PluginRuntimeSnapshot>>;
    readonly getHostConfig: () => Effect.Effect<PluginHostConfigType>;
    readonly updateHostConfig: (
      patch: Partial<PluginHostConfigType>,
    ) => Effect.Effect<PluginHostConfigType, PluginHostError>;
    readonly refresh: () => Effect.Effect<ReadonlyArray<PluginRuntimeSnapshot>>;
    readonly enablePlugin: (id: string) => Effect.Effect<PluginRuntimeSnapshot, PluginHostError>;
    readonly disablePlugin: (id: string) => Effect.Effect<PluginRuntimeSnapshot, PluginHostError>;
    readonly reloadPlugin: (id: string) => Effect.Effect<PluginRuntimeSnapshot, PluginHostError>;
    readonly updatePluginConfig: (
      id: string,
      rawConfig: unknown,
    ) => Effect.Effect<PluginRuntimeSnapshot, PluginHostError>;
    readonly setPluginMeshShare: (
      id: string,
      share: boolean,
    ) => Effect.Effect<PluginRuntimeSnapshot, PluginHostError>;
    readonly callTool: (
      pluginId: string,
      toolName: string,
      args: Record<string, unknown>,
      options?: { readonly requireMeshShare?: boolean },
    ) => Effect.Effect<PluginToolCallResult, PluginHostError>;
    readonly invokeAction: (
      pluginId: string,
      actionId: string,
      payload: Record<string, unknown>,
    ) => Effect.Effect<Record<string, unknown>, PluginHostError>;
    readonly handlePluginRoute: (
      pluginId: string,
      request: PluginRouteRequest,
      options?: { readonly requireMeshShare?: boolean },
    ) => Effect.Effect<PluginRouteResponse, PluginHostError>;
    readonly installPlugin: (input: {
      readonly source: string;
      readonly sha256?: string;
    }) => Effect.Effect<PluginRuntimeSnapshot, PluginHostError>;
    readonly uninstallPlugin: (
      id: string,
      options?: { readonly removeConfig?: boolean },
    ) => Effect.Effect<void, PluginHostError>;
    readonly listLocalExposedTools: () => Effect.Effect<ReadonlyArray<PluginExposedToolEntry>>;
    readonly changes: Stream.Stream<void>;
  }
>()("quixotic-cli/plugins/PluginHost") {}

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const envPluginsDir = Option.getOrUndefined(
    yield* Config.String("QUIXOTIC_PLUGINS_DIR").pipe(Config.option),
  );
  const pluginsDir = envPluginsDir?.trim() || NodePath.join(config.baseDir, "plugins");
  const dataRootDir = NodePath.join(pluginsDir, PLUGIN_DATA_DIRNAME);
  const hostConfigPath = NodePath.join(pluginsDir, HOST_CONFIG_FILENAME);

  const records = new Map<string, PluginEntryRecord>();
  let hostConfig: PluginHostConfigType = defaultHostConfig();
  const changesPubSub = yield* PubSub.unbounded<void>();
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  let writeLock: Promise<void> = Promise.resolve();

  const withSerializeLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = writeLock;
    let release!: () => void;
    writeLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const emitChange = () => {
    runSync(PubSub.publish(changesPubSub, undefined));
  };

  const loadHostConfigFromDisk = async (): Promise<void> => {
    try {
      const raw = await NodeFSP.readFile(hostConfigPath, "utf8");
      hostConfig = decodeHostConfig(JSON.parse(raw));
    } catch {
      hostConfig = defaultHostConfig();
    }
  };

  const saveHostConfigToDisk = async (): Promise<void> => {
    await writeFileAtomic(hostConfigPath, `${JSON.stringify(hostConfig, null, 2)}\n`, 0o600);
  };

  const toSnapshot = (record: PluginEntryRecord): PluginRuntimeSnapshot => {
    const manifest = record.manifest ?? buildFallbackManifest(record.id);
    const { redacted, configuredFields } = redactPluginConfig(manifest.configSchema, record.config);
    return {
      id: record.id,
      manifest,
      enabled: record.enabled,
      meshShare: record.meshShare,
      state: record.state,
      summary: record.summary,
      runtimeVersion: record.runtimeVersion,
      lastError: record.lastError,
      details: { ...record.details },
      config: redacted,
      configuredFields,
      tools: Array.from(record.tools.values(), (entry) => entry.definition),
      loadedAt: record.loadedAt,
    };
  };

  const stopRecordRuntime = async (record: PluginEntryRecord): Promise<void> => {
    record.generation += 1;
    const mod = record.moduleInstance;
    record.moduleInstance = null;
    if (mod?.stop) {
      try {
        await mod.stop();
      } catch (error) {
        // @effect-diagnostics-next-line globalConsole:off -- Isolates stop() exceptions from async plugin teardown without crashing Effect fibers.
        console.warn(`[plugin:${record.id}] stop() error:`, error);
      }
    }
    const client = record.mcpClient;
    record.mcpClient = null;
    if (client) {
      await client.close().catch(() => undefined);
    }
    const sidecars = [...record.sidecars];
    record.sidecars.clear();
    await Promise.all(sidecars.map((sidecar) => sidecar.stop().catch(() => undefined)));
    record.tools.clear();
    record.routes.clear();
    record.actions.clear();
  };

  const buildPluginContext = (
    record: PluginEntryRecord,
    manifest: PluginManifestType,
    dataDir: string,
    generation: number,
  ): PluginContext => {
    const logger = makeScopedLogger(manifest.id);
    const isCurrent = () => record.generation === generation;
    return {
      apiVersion: PLUGIN_API_VERSION,
      pluginId: manifest.id,
      pluginDir: record.pluginDir,
      dataDir,
      config: Object.freeze({ ...record.config }),
      logger,
      registerMcpTool: (definition, handler) => {
        if (!isCurrent()) return;
        const cleanName = definition.name.trim();
        if (!cleanName) {
          throw new Error("Tool name must not be empty.");
        }
        record.tools.set(cleanName, {
          definition: {
            ...definition,
            name: cleanName,
            inputSchema: definition.inputSchema ?? { type: "object", properties: {} },
          },
          handler,
        });
        emitChange();
      },
      unregisterMcpTool: (name) => {
        if (!isCurrent()) return;
        if (record.tools.delete(name)) {
          emitChange();
        }
      },
      registerRoute: (method, subpath, handler) => {
        if (!isCurrent()) return;
        const key = `${method.toUpperCase()} ${sanitizeRouteSubpath(subpath)}`;
        record.routes.set(key, {
          method: method.toUpperCase(),
          subpath: sanitizeRouteSubpath(subpath),
          handler,
        });
      },
      registerAction: (actionId, handler) => {
        if (!isCurrent()) return;
        record.actions.set(actionId, handler);
      },
      spawnSidecar: async (spec) => {
        if (!isCurrent()) {
          throw new Error("Plugin stopped before spawning sidecar.");
        }
        const handle = await spawnSupervisedSidecar(spec, logger);
        if (!isCurrent()) {
          await handle.stop().catch(() => undefined);
          throw new Error("Plugin reloaded while spawning sidecar.");
        }
        record.sidecars.add(handle);
        return {
          ...handle,
          get pid() {
            return handle.pid;
          },
          stop: async () => {
            record.sidecars.delete(handle);
            await handle.stop();
          },
        };
      },
      createMcpClient: async (options) => {
        if (!isCurrent()) {
          throw new Error("Plugin stopped before creating MCP client.");
        }
        const client = await createPluginMcpClient(options);
        if (!isCurrent()) {
          await client.close().catch(() => undefined);
          throw new Error("Plugin reloaded while connecting MCP client.");
        }
        record.mcpClient = client;
        return client;
      },
      setStatus: (patch: PluginStatusPatch) => {
        if (!isCurrent()) return;
        if (patch.state !== undefined) record.state = patch.state;
        if (patch.summary !== undefined) record.summary = patch.summary;
        if (patch.runtimeVersion !== undefined) record.runtimeVersion = patch.runtimeVersion;
        if (patch.lastError !== undefined) record.lastError = patch.lastError;
        if (patch.details !== undefined) record.details = { ...patch.details };
        emitChange();
      },
    };
  };

  const startDeclarativeMcpProxy = async (
    record: PluginEntryRecord,
    manifest: PluginManifestType,
    ctx: PluginContext,
  ): Promise<void> => {
    const proxy = manifest.mcpProxy;
    if (!proxy) {
      throw new Error("Plugin type 'mcp-proxy' requires mcpProxy configuration in plugin.json.");
    }
    const prefix = manifest.toolPrefix ?? `${manifest.id}_`;
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(proxy.env ?? {})) {
      env[k] = interpolateTemplate(v, record.config);
    }
    const client = await ctx.createMcpClient({
      transport: proxy.transport,
      ...(proxy.url ? { url: interpolateTemplate(proxy.url, record.config) } : {}),
      ...(proxy.bearerToken
        ? { bearerToken: interpolateTemplate(proxy.bearerToken, record.config) }
        : {}),
      ...(proxy.command ? { command: interpolateTemplate(proxy.command, record.config) } : {}),
      ...(proxy.args
        ? { args: proxy.args.map((arg) => interpolateTemplate(arg, record.config)) }
        : {}),
      ...(proxy.cwd ? { cwd: interpolateTemplate(proxy.cwd, record.config) } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
    });
    const tools = await client.listTools();
    for (const tool of tools) {
      const exposedName = `${prefix}${tool.name}`;
      ctx.registerMcpTool(
        {
          ...tool,
          name: exposedName,
        },
        (args) => client.callTool(tool.name, args),
      );
    }
    ctx.setStatus({
      state: "running",
      summary: {
        en: `Connected (${tools.length} tools)`,
        zh: `已连接（${tools.length} 个工具）`,
      },
    });
  };

  const startRecord = async (record: PluginEntryRecord): Promise<void> => {
    await stopRecordRuntime(record);
    const manifest = record.manifest;
    if (!manifest) {
      record.state = "error";
      emitChange();
      return;
    }

    const enabledOverride = hostConfig.enabledPlugins[manifest.id];
    record.enabled = enabledOverride ?? manifest.defaultEnabled ?? true;
    const shareOverride = hostConfig.meshShareOverrides[manifest.id];
    record.meshShare = !manifest.localOnly && (shareOverride ?? manifest.defaultMeshShare ?? false);

    if (!record.enabled) {
      record.state = "disabled";
      record.lastError = null;
      record.summary = null;
      emitChange();
      return;
    }

    const generation = record.generation;
    const dataDir = NodePath.join(dataRootDir, manifest.id);
    await NodeFSP.mkdir(dataDir, { recursive: true });

    record.state = "starting";
    record.lastError = null;
    record.summary = null;
    record.runtimeVersion = null;
    record.details = {};
    emitChange();

    const ctx = buildPluginContext(record, manifest, dataDir, generation);
    try {
      if (manifest.type === "mcp-proxy") {
        await startDeclarativeMcpProxy(record, manifest, ctx);
      } else {
        const entryRel = manifest.entry ?? "entry.mjs";
        const realPluginDir = await NodeFSP.realpath(record.pluginDir);
        const resolvedEntry = await NodeFSP.realpath(NodePath.resolve(realPluginDir, entryRel));
        if (!isWithinDirectory(realPluginDir, resolvedEntry)) {
          throw new Error(`Plugin entry '${entryRel}' escapes plugin directory.`);
        }
        // @effect-diagnostics-next-line globalDate:off -- Cache-busting query token ensures dynamic ESM hot-reload bypasses module cache.
        const entryUrl = `${NodeURL.pathToFileURL(resolvedEntry).href}?rev=${Date.now()}-${generation}`;
        const imported = (await import(entryUrl)) as Partial<PluginModule> & {
          readonly default?: Partial<PluginModule>;
        };
        const loadedModule =
          imported.default && typeof imported.default === "object" ? imported.default : imported;
        if (typeof loadedModule.start !== "function") {
          throw new Error(`Plugin entry '${entryRel}' must export a start(ctx) function.`);
        }
        if (record.generation !== generation) return;
        record.moduleInstance = loadedModule as PluginModule;
        await loadedModule.start(ctx);
      }
      if (record.generation === generation && record.state === "starting") {
        record.state = "running";
      }
      // @effect-diagnostics-next-line globalDate:off -- Wall-clock load timestamp displayed in plugin runtime snapshots.
      record.loadedAt = new Date().toISOString();
      emitChange();
    } catch (error) {
      if (record.generation !== generation) return;
      const message = error instanceof Error ? error.message : String(error);
      record.state = "error";
      record.lastError = message;
      await stopRecordRuntime(record);
      record.state = "error";
      record.lastError = message;
      emitChange();
    }
  };

  const loadSinglePluginFromDisk = async (
    dirName: string,
    pluginDir: string,
  ): Promise<PluginEntryRecord> => {
    const manifestPath = NodePath.join(pluginDir, PLUGIN_MANIFEST_FILENAME);
    let manifest: PluginManifestType | null = null;
    let manifestError: string | null = null;
    let effectiveId = dirName;
    try {
      const rawManifest = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8")) as unknown;
      manifest = decodeManifest(rawManifest);
      effectiveId = manifest.id;
    } catch (error) {
      manifestError = error instanceof Error ? error.message : String(error);
    }

    let rawConfig: unknown = {};
    const configPath = NodePath.join(pluginDir, PLUGIN_CONFIG_FILENAME);
    try {
      rawConfig = JSON.parse(await NodeFSP.readFile(configPath, "utf8"));
    } catch {
      rawConfig = {};
    }
    const { config: normalizedConfig } = validateAndApplyConfigDefaults(
      manifest?.configSchema,
      rawConfig,
    );

    const existing = records.get(effectiveId);
    if (existing) {
      await stopRecordRuntime(existing);
    }

    const record: PluginEntryRecord = {
      id: effectiveId,
      pluginDir,
      manifest,
      enabled: hostConfig.enabledPlugins[effectiveId] ?? manifest?.defaultEnabled ?? true,
      meshShare:
        !manifest?.localOnly &&
        (hostConfig.meshShareOverrides[effectiveId] ?? manifest?.defaultMeshShare ?? false),
      state: manifestError ? "error" : "disabled",
      summary: null,
      runtimeVersion: null,
      lastError: manifestError,
      details: {},
      config: normalizedConfig,
      moduleInstance: null,
      mcpClient: null,
      sidecars: new Set(),
      tools: new Map(),
      routes: new Map(),
      actions: new Map(),
      loadedAt: null,
      generation: (existing?.generation ?? 0) + 1,
    };
    records.set(effectiveId, record);
    await startRecord(record);
    return record;
  };

  const discoverAndLoadAll = async (): Promise<void> => {
    await NodeFSP.mkdir(pluginsDir, { recursive: true });
    await NodeFSP.mkdir(dataRootDir, { recursive: true });
    await loadHostConfigFromDisk();

    const entries = await NodeFSP.readdir(pluginsDir, { withFileTypes: true }).catch(
      () => [] as Array<NodeFS.Dirent>,
    );
    const seenIds = new Set<string>();
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
      const pluginDir = NodePath.join(pluginsDir, entry.name);
      const manifestPath = NodePath.join(pluginDir, PLUGIN_MANIFEST_FILENAME);
      if (!NodeFS.existsSync(manifestPath)) continue;
      const loaded = await loadSinglePluginFromDisk(entry.name, pluginDir);
      seenIds.add(loaded.id);
    }

    const staleIds: Array<string> = [];
    for (const id of records.keys()) {
      if (!seenIds.has(id)) {
        staleIds.push(id);
      }
    }
    for (const id of staleIds) {
      const record = records.get(id);
      if (record) {
        await stopRecordRuntime(record);
        records.delete(id);
      }
    }
    emitChange();
  };

  const requireRecord = (id: string): PluginEntryRecord => {
    const record = records.get(id);
    if (!record) {
      throw new PluginHostError({
        status: 404,
        code: "plugin_not_found",
        message: `Plugin '${id}' is not installed.`,
      });
    }
    return record;
  };

  const runPluginPromise = <A>(
    promiseFactory: () => Promise<A>,
  ): Effect.Effect<A, PluginHostError> =>
    Effect.tryPromise({
      try: promiseFactory,
      catch: (error) =>
        isPluginHostError(error)
          ? error
          : new PluginHostError({
              status: 500,
              code: "plugin_host_error",
              message: error instanceof Error ? error.message : String(error),
            }),
    });

  yield* Effect.promise(() => discoverAndLoadAll()).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Initial plugin discovery failed", { cause })),
  );

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await Promise.all([...records.values()].map((record) => stopRecordRuntime(record)));
    }),
  );

  return PluginHost.of({
    getPluginsDir: () => pluginsDir,
    listPlugins: Effect.fn("PluginHost.listPlugins")(function* () {
      return yield* Effect.sync(() =>
        [...records.values()].map(toSnapshot).toSorted((a, b) => a.id.localeCompare(b.id)),
      );
    }),
    getHostConfig: Effect.fn("PluginHost.getHostConfig")(function* () {
      return yield* Effect.sync(() => hostConfig);
    }),
    updateHostConfig: Effect.fn("PluginHost.updateHostConfig")(function* (patch) {
      return yield* runPluginPromise(() =>
        withSerializeLock(async () => {
          hostConfig = {
            ...hostConfig,
            ...(patch.meshFederationEnabled !== undefined
              ? { meshFederationEnabled: patch.meshFederationEnabled }
              : {}),
            ...(patch.enabledPlugins !== undefined
              ? { enabledPlugins: { ...hostConfig.enabledPlugins, ...patch.enabledPlugins } }
              : {}),
            ...(patch.meshShareOverrides !== undefined
              ? {
                  meshShareOverrides: {
                    ...hostConfig.meshShareOverrides,
                    ...patch.meshShareOverrides,
                  },
                }
              : {}),
            ...(patch.disabledFederatedPlugins !== undefined
              ? {
                  disabledFederatedPlugins: {
                    ...hostConfig.disabledFederatedPlugins,
                    ...patch.disabledFederatedPlugins,
                  },
                }
              : {}),
          };
          await saveHostConfigToDisk();
          emitChange();
          return hostConfig;
        }),
      );
    }),
    refresh: Effect.fn("PluginHost.refresh")(function* () {
      yield* Effect.promise(() => withSerializeLock(() => discoverAndLoadAll()));
      return [...records.values()].map(toSnapshot).toSorted((a, b) => a.id.localeCompare(b.id));
    }),
    enablePlugin: Effect.fn("PluginHost.enablePlugin")(function* (id) {
      return yield* runPluginPromise(() =>
        withSerializeLock(async () => {
          const record = requireRecord(id);
          hostConfig = {
            ...hostConfig,
            enabledPlugins: { ...hostConfig.enabledPlugins, [id]: true },
          };
          await saveHostConfigToDisk();
          await startRecord(record);
          return toSnapshot(record);
        }),
      );
    }),
    disablePlugin: Effect.fn("PluginHost.disablePlugin")(function* (id) {
      return yield* runPluginPromise(() =>
        withSerializeLock(async () => {
          const record = requireRecord(id);
          hostConfig = {
            ...hostConfig,
            enabledPlugins: { ...hostConfig.enabledPlugins, [id]: false },
          };
          await saveHostConfigToDisk();
          await startRecord(record);
          return toSnapshot(record);
        }),
      );
    }),
    reloadPlugin: Effect.fn("PluginHost.reloadPlugin")(function* (id) {
      return yield* runPluginPromise(() =>
        withSerializeLock(async () => {
          const record = requireRecord(id);
          const reloaded = await loadSinglePluginFromDisk(
            NodePath.basename(record.pluginDir),
            record.pluginDir,
          );
          return toSnapshot(reloaded);
        }),
      );
    }),
    updatePluginConfig: Effect.fn("PluginHost.updatePluginConfig")(function* (id, rawConfig) {
      return yield* runPluginPromise(() =>
        withSerializeLock(async () => {
          const record = requireRecord(id);
          if (!record.manifest) {
            throw new PluginHostError({
              status: 400,
              code: "invalid_manifest",
              message: `Plugin '${id}' does not have a valid manifest.`,
            });
          }
          const { config: nextConfig, errors } = validateAndApplyConfigDefaults(
            record.manifest.configSchema,
            rawConfig,
            record.config,
          );
          if (errors.length > 0) {
            throw new PluginHostError({
              status: 400,
              code: "invalid_config",
              message: errors.join(" "),
            });
          }
          // Preserve existing password fields if UI submitted an empty string placeholder.
          const schema = record.manifest.configSchema ?? [];
          const inputObj =
            typeof rawConfig === "object" && rawConfig !== null && !Array.isArray(rawConfig)
              ? (rawConfig as Record<string, unknown>)
              : {};
          for (const field of schema) {
            if (
              field.type === "password" &&
              (!Object.hasOwn(inputObj, field.key) || inputObj[field.key] === "")
            ) {
              nextConfig[field.key] = record.config[field.key] ?? "";
            }
          }
          record.config = nextConfig;
          const configPath = NodePath.join(record.pluginDir, PLUGIN_CONFIG_FILENAME);
          await writeFileAtomic(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, 0o600);

          if (
            record.enabled &&
            record.moduleInstance?.onConfigChange &&
            record.state === "running"
          ) {
            const dataDir = NodePath.join(dataRootDir, record.id);
            const ctx = buildPluginContext(record, record.manifest, dataDir, record.generation);
            try {
              await record.moduleInstance.onConfigChange(Object.freeze({ ...nextConfig }), ctx);
              emitChange();
            } catch (error) {
              record.lastError = error instanceof Error ? error.message : String(error);
              await startRecord(record);
            }
          } else {
            await startRecord(record);
          }
          return toSnapshot(record);
        }),
      );
    }),
    setPluginMeshShare: Effect.fn("PluginHost.setPluginMeshShare")(function* (id, share) {
      return yield* runPluginPromise(() =>
        withSerializeLock(async () => {
          const record = requireRecord(id);
          if (share && record.manifest?.localOnly) {
            throw new PluginHostError({
              status: 403,
              code: "mesh_share_disabled",
              message: `Plugin '${id}' is restricted to this machine.`,
            });
          }
          hostConfig = {
            ...hostConfig,
            meshShareOverrides: { ...hostConfig.meshShareOverrides, [id]: share },
          };
          record.meshShare = share;
          await saveHostConfigToDisk();
          emitChange();
          return toSnapshot(record);
        }),
      );
    }),
    callTool: Effect.fn("PluginHost.callTool")(function* (pluginId, toolName, args, options) {
      return yield* runPluginPromise(async () => {
        const record = requireRecord(pluginId);
        if (options?.requireMeshShare && !record.meshShare) {
          throw new PluginHostError({
            status: 403,
            code: "mesh_share_disabled",
            message: `Plugin '${pluginId}' is not shared over EasyTier mesh.`,
          });
        }
        if (!record.enabled || record.state !== "running") {
          throw new PluginHostError({
            status: 409,
            code: "plugin_not_running",
            message: `Plugin '${pluginId}' is not running (state=${record.state}).`,
          });
        }
        const entry = record.tools.get(toolName);
        if (!entry) {
          throw new PluginHostError({
            status: 404,
            code: "tool_not_found",
            message: `Tool '${toolName}' is not registered by plugin '${pluginId}'.`,
          });
        }
        return await entry.handler(args);
      });
    }),
    invokeAction: Effect.fn("PluginHost.invokeAction")(function* (pluginId, actionId, payload) {
      return yield* runPluginPromise(async () => {
        const record = requireRecord(pluginId);
        const handler = record.actions.get(actionId);
        if (!handler) {
          throw new PluginHostError({
            status: 404,
            code: "action_not_found",
            message: `Action '${actionId}' is not available on plugin '${pluginId}'.`,
          });
        }
        return await handler(payload);
      });
    }),
    handlePluginRoute: Effect.fn("PluginHost.handlePluginRoute")(
      function* (pluginId, request, options) {
        return yield* runPluginPromise(async () => {
          const record = requireRecord(pluginId);
          if (options?.requireMeshShare && !record.meshShare) {
            throw new PluginHostError({
              status: 403,
              code: "mesh_share_disabled",
              message: `Plugin '${pluginId}' is not shared over EasyTier mesh.`,
            });
          }
          if (!record.enabled || record.state !== "running") {
            throw new PluginHostError({
              status: 409,
              code: "plugin_not_running",
              message: `Plugin '${pluginId}' is not running (state=${record.state}).`,
            });
          }
          const method = request.method.toUpperCase();
          const subpath = sanitizeRouteSubpath(request.subpath);
          const exact = record.routes.get(`${method} ${subpath}`);
          const route =
            exact ??
            [...record.routes.values()].find(
              (candidate) =>
                candidate.method === method &&
                candidate.subpath.endsWith("/*") &&
                subpath.startsWith(candidate.subpath.slice(0, -1)),
            );
          if (!route) {
            throw new PluginHostError({
              status: 404,
              code: "route_not_found",
              message: `Route '${method} ${subpath}' not found on plugin '${pluginId}'.`,
            });
          }
          return await route.handler({ ...request, method, subpath });
        });
      },
    ),
    installPlugin: Effect.fn("PluginHost.installPlugin")(function* ({ source, sha256 }) {
      return yield* runPluginPromise(() =>
        withSerializeLock(async () => {
          const trimmedSource = source.trim();
          if (!trimmedSource) {
            throw new PluginHostError({
              status: 400,
              code: "invalid_source",
              message: "Plugin source path or HTTPS URL is required.",
            });
          }
          await NodeFSP.mkdir(pluginsDir, { recursive: true });
          const stagingRoot = await NodeFSP.mkdtemp(NodePath.join(pluginsDir, ".staging-install-"));
          try {
            let candidateRoot: string;
            if (/^https:\/\//iu.test(trimmedSource)) {
              const controller = new AbortController();
              // @effect-diagnostics-next-line globalTimers:off -- AbortSignal timeout around HTTPS plugin download inside async installer helper.
              const timer = setTimeout(() => controller.abort(), INSTALL_TIMEOUT_MS);
              let archiveBytes: Buffer;
              let contentType = "";
              try {
                // @effect-diagnostics-next-line globalFetch:off -- Downloads plugin packages directly over HTTPS inside async installer helper.
                const res = await fetch(trimmedSource, { signal: controller.signal });
                if (!res.ok) {
                  throw new PluginHostError({
                    status: 502,
                    code: "download_failed",
                    message: `Failed to download plugin package: HTTP ${res.status}.`,
                  });
                }
                contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
                const rawBuffer = Buffer.from(await res.arrayBuffer());
                if (rawBuffer.byteLength > MAX_INSTALL_BYTES) {
                  throw new PluginHostError({
                    status: 413,
                    code: "package_too_large",
                    message: "Plugin package exceeds 50 MB limit.",
                  });
                }
                archiveBytes = rawBuffer;
              } finally {
                clearTimeout(timer);
              }
              if (sha256 && sha256.trim().length > 0) {
                const actual = NodeCrypto.createHash("sha256")
                  .update(archiveBytes)
                  .digest("hex")
                  .toLowerCase();
                const expected = sha256.trim().toLowerCase();
                if (actual !== expected) {
                  throw new PluginHostError({
                    status: 400,
                    code: "checksum_mismatch",
                    message: `SHA-256 mismatch: expected ${expected}, got ${actual}.`,
                  });
                }
              }
              const archivePath = NodePath.join(stagingRoot, "package.archive");
              const extractDir = NodePath.join(stagingRoot, "extracted");
              await NodeFSP.mkdir(extractDir, { recursive: true });
              await NodeFSP.writeFile(archivePath, archiveBytes);
              const lowerUrl = trimmedSource.split("?", 1)[0]!.toLowerCase();
              if (lowerUrl.endsWith(".zip") || contentType.includes("zip")) {
                await extractZipArchive(archivePath, extractDir);
              } else {
                await extractTarGzArchive(archivePath, extractDir);
              }
              candidateRoot = await resolveExtractedPluginRoot(extractDir);
            } else if (/^http:\/\//iu.test(trimmedSource)) {
              throw new PluginHostError({
                status: 400,
                code: "insecure_source",
                message: "Only local paths and https:// archive URLs are allowed.",
              });
            } else {
              const resolvedLocal = NodePath.resolve(trimmedSource);
              const stat = await NodeFSP.stat(resolvedLocal).catch(() => null);
              if (!stat) {
                throw new PluginHostError({
                  status: 404,
                  code: "source_not_found",
                  message: `Source path '${trimmedSource}' does not exist.`,
                });
              }
              const extractDir = NodePath.join(stagingRoot, "extracted");
              await NodeFSP.mkdir(extractDir, { recursive: true });
              if (stat.isDirectory()) {
                await copyDirectoryWithoutConfig(resolvedLocal, extractDir);
                candidateRoot = extractDir;
              } else {
                if (sha256 && sha256.trim().length > 0) {
                  const archiveBytes = await NodeFSP.readFile(resolvedLocal);
                  const actual = NodeCrypto.createHash("sha256")
                    .update(archiveBytes)
                    .digest("hex")
                    .toLowerCase();
                  if (actual !== sha256.trim().toLowerCase()) {
                    throw new PluginHostError({
                      status: 400,
                      code: "checksum_mismatch",
                      message: `SHA-256 mismatch for local archive.`,
                    });
                  }
                }
                if (resolvedLocal.toLowerCase().endsWith(".zip")) {
                  await extractZipArchive(resolvedLocal, extractDir);
                } else {
                  await extractTarGzArchive(resolvedLocal, extractDir);
                }
                candidateRoot = await resolveExtractedPluginRoot(extractDir);
              }
            }

            const manifestPath = NodePath.join(candidateRoot, PLUGIN_MANIFEST_FILENAME);
            let manifest: PluginManifestType;
            try {
              const rawManifest = JSON.parse(
                await NodeFSP.readFile(manifestPath, "utf8"),
              ) as unknown;
              manifest = decodeManifest(rawManifest);
            } catch (error) {
              throw new PluginHostError({
                status: 400,
                code: "invalid_manifest",
                message: `Invalid ${PLUGIN_MANIFEST_FILENAME}: ${error instanceof Error ? error.message : String(error)}`,
              });
            }

            const targetDir = NodePath.join(pluginsDir, manifest.id);
            const existingRecord = records.get(manifest.id);
            if (existingRecord) {
              await stopRecordRuntime(existingRecord);
            }

            // Preserve user config.json across plugin upgrades.
            let preservedConfig: string | null = null;
            const existingConfigPath = NodePath.join(targetDir, PLUGIN_CONFIG_FILENAME);
            try {
              preservedConfig = await NodeFSP.readFile(existingConfigPath, "utf8");
            } catch {
              preservedConfig = null;
            }

            const nextPackageDir = NodePath.join(stagingRoot, "ready");
            await copyDirectoryWithoutConfig(candidateRoot, nextPackageDir);
            if (preservedConfig !== null) {
              await writeFileAtomic(
                NodePath.join(nextPackageDir, PLUGIN_CONFIG_FILENAME),
                preservedConfig,
                0o600,
              );
            }

            const backupDir = NodeFS.existsSync(targetDir)
              ? NodePath.join(pluginsDir, `.backup-${manifest.id}-${NodeCrypto.randomUUID()}`)
              : null;
            if (backupDir) {
              await NodeFSP.rename(targetDir, backupDir);
            }
            try {
              await NodeFSP.rename(nextPackageDir, targetDir);
              if (backupDir) {
                await NodeFSP.rm(backupDir, { recursive: true, force: true });
              }
            } catch (swapError) {
              if (backupDir && NodeFS.existsSync(backupDir) && !NodeFS.existsSync(targetDir)) {
                await NodeFSP.rename(backupDir, targetDir).catch(() => undefined);
              }
              throw swapError;
            }

            const loaded = await loadSinglePluginFromDisk(manifest.id, targetDir);
            return toSnapshot(loaded);
          } finally {
            await NodeFSP.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
          }
        }),
      );
    }),
    uninstallPlugin: Effect.fn("PluginHost.uninstallPlugin")(function* (id, options) {
      return yield* runPluginPromise(() =>
        withSerializeLock(async () => {
          const record = requireRecord(id);
          await stopRecordRuntime(record);
          const pluginDir = record.pluginDir;
          records.delete(id);
          if (options?.removeConfig) {
            await NodeFSP.rm(pluginDir, { recursive: true, force: true });
          } else {
            const cfgPath = NodePath.join(pluginDir, PLUGIN_CONFIG_FILENAME);
            let savedConfig: string | null = null;
            try {
              savedConfig = await NodeFSP.readFile(cfgPath, "utf8");
            } catch {
              savedConfig = null;
            }
            await NodeFSP.rm(pluginDir, { recursive: true, force: true });
            if (savedConfig !== null) {
              const backupPath = NodePath.join(pluginsDir, "_config-backups", `${id}.json`);
              await writeFileAtomic(backupPath, savedConfig, 0o600).catch(() => undefined);
            }
          }
          emitChange();
        }),
      );
    }),
    listLocalExposedTools: Effect.fn("PluginHost.listLocalExposedTools")(function* () {
      return yield* Effect.sync(() => {
        const entries: Array<PluginExposedToolEntry> = [];
        for (const record of records.values()) {
          if (!record.enabled || record.state !== "running") continue;
          for (const [toolName, toolRecord] of record.tools) {
            entries.push({
              source: "local",
              toolName,
              pluginId: record.id,
              definition: toolRecord.definition,
            });
          }
        }
        return entries;
      });
    }),
    changes: Stream.fromPubSub(changesPubSub),
  });
});

export const layer = Layer.effect(PluginHost, make);
