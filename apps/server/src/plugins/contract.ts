import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const PLUGIN_API_VERSION = 1 as const;

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{0,63}$/u;

export const PluginLocalizedText = Schema.Union([
  Schema.String,
  Schema.Record(Schema.String, Schema.String),
]);
export type LocalizedText = typeof PluginLocalizedText.Type;

export const PluginConfigFieldType = Schema.Literals([
  "string",
  "path",
  "boolean",
  "number",
  "select",
  "password",
  "string-array",
]);
export type PluginConfigFieldType = typeof PluginConfigFieldType.Type;

export const PluginConfigSelectOption = Schema.Struct({
  value: Schema.String,
  label: PluginLocalizedText,
});
export type PluginConfigSelectOption = typeof PluginConfigSelectOption.Type;

export const PluginConfigFieldSchema = Schema.Struct({
  key: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,64}$/u)),
  type: PluginConfigFieldType,
  label: PluginLocalizedText,
  description: Schema.optionalKey(PluginLocalizedText),
  default: Schema.optionalKey(Schema.Unknown),
  required: Schema.optionalKey(Schema.Boolean),
  placeholder: Schema.optionalKey(PluginLocalizedText),
  options: Schema.optionalKey(Schema.Array(PluginConfigSelectOption)),
});
export type PluginConfigFieldSchema = typeof PluginConfigFieldSchema.Type;

export const PluginActionVariant = Schema.Literals(["default", "outline", "destructive"]);
export type PluginActionVariant = typeof PluginActionVariant.Type;

export const PluginActionManifest = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,64}$/u)),
  label: PluginLocalizedText,
  description: Schema.optionalKey(PluginLocalizedText),
  variant: Schema.optionalKey(PluginActionVariant),
});
export type PluginActionManifest = typeof PluginActionManifest.Type;

export const PluginMcpProxyConfig = Schema.Struct({
  transport: Schema.Literals(["stdio", "http"]),
  command: Schema.optionalKey(Schema.String),
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  cwd: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  url: Schema.optionalKey(Schema.String),
  bearerToken: Schema.optionalKey(Schema.String),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type PluginMcpProxyConfig = typeof PluginMcpProxyConfig.Type;

export const PluginManifest = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(PLUGIN_ID_PATTERN)),
  version: Schema.String.check(Schema.isNonEmpty()),
  apiVersion: Schema.Literal(PLUGIN_API_VERSION),
  type: Schema.Literals(["module", "mcp-proxy"]),
  displayName: PluginLocalizedText,
  description: Schema.optionalKey(PluginLocalizedText),
  entry: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
  toolPrefix: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9_]{0,32}$/u))),
  defaultEnabled: Schema.optionalKey(Schema.Boolean),
  defaultMeshShare: Schema.optionalKey(Schema.Boolean),
  localOnly: Schema.optionalKey(Schema.Boolean),
  configSchema: Schema.optionalKey(Schema.Array(PluginConfigFieldSchema)),
  actions: Schema.optionalKey(Schema.Array(PluginActionManifest)),
  mcpProxy: Schema.optionalKey(PluginMcpProxyConfig),
});
export type PluginManifest = typeof PluginManifest.Type;

export const PluginHostConfig = Schema.Struct({
  meshFederationEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  enabledPlugins: Schema.Record(Schema.String, Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.sync((): Record<string, boolean> => ({}))),
  ),
  meshShareOverrides: Schema.Record(Schema.String, Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.sync((): Record<string, boolean> => ({}))),
  ),
  disabledFederatedPlugins: Schema.Record(Schema.String, Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.sync((): Record<string, boolean> => ({}))),
  ),
});
export type PluginHostConfig = typeof PluginHostConfig.Type;

export type PluginLifecycleState = "disabled" | "starting" | "running" | "error";

export interface PluginToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface PluginMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: PluginToolAnnotations;
}

export type PluginToolContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

export interface PluginToolCallResult {
  readonly isError?: boolean;
  readonly content: ReadonlyArray<PluginToolContentPart>;
  readonly structuredContent?: Record<string, unknown>;
}

export interface PluginRouteRequest {
  readonly method: string;
  readonly subpath: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly bodyText?: string;
}

export interface PluginRouteResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string | Uint8Array;
}

export interface PluginSidecarSpec {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdinText?: string;
  readonly readyPattern?: RegExp;
  readonly startupTimeoutMs?: number;
  readonly restartOnCrash?: boolean;
  readonly maxRestarts?: number;
  readonly onCrash?: (info: {
    readonly code: number | null;
    readonly signal: string | null;
    readonly recentLogs: ReadonlyArray<string>;
  }) => void;
  readonly onRestart?: (info: {
    readonly matchedLine: string | null;
    readonly readyMatch: ReadonlyArray<string> | null;
  }) => void | Promise<void>;
}

export interface PluginSidecarHandle {
  readonly pid: number | undefined;
  readonly matchedLine: string | null;
  readonly readyMatch: ReadonlyArray<string> | null;
  readonly recentLogs: () => ReadonlyArray<string>;
  readonly stop: () => Promise<void>;
}

export interface PluginMcpClientOptions {
  readonly transport: "http" | "stdio";
  readonly url?: string;
  readonly bearerToken?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly requestTimeoutMs?: number;
}

export interface PluginMcpClientHandle {
  readonly initialize: () => Promise<void>;
  readonly listTools: () => Promise<ReadonlyArray<PluginMcpToolDefinition>>;
  readonly callTool: (name: string, args: Record<string, unknown>) => Promise<PluginToolCallResult>;
  readonly readResource: (uri: string) => Promise<{
    readonly text?: string;
    readonly mimeType?: string;
  }>;
  readonly close: () => Promise<void>;
}

export interface PluginStatusPatch {
  readonly state?: PluginLifecycleState;
  readonly summary?: LocalizedText | null;
  readonly runtimeVersion?: string | null;
  readonly lastError?: string | null;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface PluginLogger {
  readonly info: (message: string, meta?: Record<string, unknown>) => void;
  readonly warn: (message: string, meta?: Record<string, unknown>) => void;
  readonly error: (message: string, meta?: Record<string, unknown>) => void;
}

export interface PluginContext {
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly dataDir: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly logger: PluginLogger;
  readonly registerMcpTool: (
    definition: PluginMcpToolDefinition,
    handler: (args: Record<string, unknown>) => Promise<PluginToolCallResult>,
  ) => void;
  readonly unregisterMcpTool: (name: string) => void;
  readonly registerRoute: (
    method: "GET" | "POST" | "PUT" | "DELETE",
    subpath: string,
    handler: (request: PluginRouteRequest) => Promise<PluginRouteResponse>,
  ) => void;
  readonly registerAction: (
    actionId: string,
    handler: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ) => void;
  readonly spawnSidecar: (spec: PluginSidecarSpec) => Promise<PluginSidecarHandle>;
  readonly createMcpClient: (options: PluginMcpClientOptions) => Promise<PluginMcpClientHandle>;
  readonly setStatus: (patch: PluginStatusPatch) => void;
}

export interface PluginModule {
  readonly start: (ctx: PluginContext) => Promise<void> | void;
  readonly onConfigChange?: (
    nextConfig: Readonly<Record<string, unknown>>,
    ctx: PluginContext,
  ) => Promise<void> | void;
  readonly stop?: () => Promise<void> | void;
}

export interface PluginRuntimeSnapshot {
  readonly id: string;
  readonly manifest: PluginManifest;
  readonly enabled: boolean;
  readonly meshShare: boolean;
  readonly state: PluginLifecycleState;
  readonly summary: LocalizedText | null;
  readonly runtimeVersion: string | null;
  readonly lastError: string | null;
  readonly details: Readonly<Record<string, unknown>>;
  readonly config: Readonly<Record<string, unknown>>;
  readonly configuredFields: ReadonlyArray<string>;
  readonly tools: ReadonlyArray<PluginMcpToolDefinition>;
  readonly loadedAt: string | null;
}

export interface FederatedPluginSnapshot {
  readonly key: string;
  readonly peerEnvironmentId: string;
  readonly peerLabel: string;
  readonly peerIp: string;
  readonly pluginId: string;
  readonly version: string;
  readonly displayName: LocalizedText;
  readonly description: LocalizedText | null;
  readonly state: PluginLifecycleState;
  readonly summary: LocalizedText | null;
  readonly tools: ReadonlyArray<PluginMcpToolDefinition>;
  readonly shadowedByLocal: boolean;
  readonly enabled: boolean;
  readonly lastSyncedAt: string;
}

export interface PluginsOverviewResponse {
  readonly pluginsDir: string;
  readonly hostConfig: PluginHostConfig;
  readonly localPlugins: ReadonlyArray<PluginRuntimeSnapshot>;
  readonly federatedPlugins: ReadonlyArray<FederatedPluginSnapshot>;
}

export interface PluginExposedToolEntry {
  readonly source: "local" | "federated";
  readonly toolName: string;
  readonly pluginId: string;
  readonly peerEnvironmentId?: string;
  readonly definition: PluginMcpToolDefinition;
}

const DEFAULT_VALUE_BY_TYPE: Record<PluginConfigFieldType, unknown> = {
  string: "",
  path: "",
  password: "",
  boolean: false,
  number: 0,
  select: "",
  "string-array": [],
};

/**
 * Applies configSchema defaults and coerces/validates incoming config values.
 * Secret fields (`password`) preserve existing stored values when omitted or blank-masked by UI.
 */
export function validateAndApplyConfigDefaults(
  schema: ReadonlyArray<PluginConfigFieldSchema> | undefined,
  rawConfig: unknown,
  existingConfig?: Readonly<Record<string, unknown>>,
): { readonly config: Record<string, unknown>; readonly errors: ReadonlyArray<string> } {
  const input =
    typeof rawConfig === "object" && rawConfig !== null && !Array.isArray(rawConfig)
      ? (rawConfig as Record<string, unknown>)
      : {};
  const fields = schema ?? [];
  const next: Record<string, unknown> = {};
  const errors: string[] = [];

  for (const field of fields) {
    const hasIncoming = Object.hasOwn(input, field.key) && input[field.key] !== undefined;
    const rawValue = hasIncoming
      ? input[field.key]
      : existingConfig && Object.hasOwn(existingConfig, field.key)
        ? existingConfig[field.key]
        : field.default !== undefined
          ? field.default
          : DEFAULT_VALUE_BY_TYPE[field.type];

    switch (field.type) {
      case "string":
      case "path": {
        if (typeof rawValue !== "string") {
          errors.push(`${field.key} must be a string.`);
          next[field.key] = "";
        } else {
          const value = rawValue.trim();
          if (field.required && value.length === 0) {
            errors.push(`${field.key} is required.`);
          }
          next[field.key] = value;
        }
        break;
      }
      case "password": {
        if (typeof rawValue !== "string") {
          errors.push(`${field.key} must be a string.`);
          next[field.key] = "";
        } else {
          if (field.required && rawValue.length === 0) {
            errors.push(`${field.key} is required.`);
          }
          next[field.key] = rawValue;
        }
        break;
      }
      case "boolean": {
        if (typeof rawValue === "boolean") {
          next[field.key] = rawValue;
        } else if (rawValue === "true" || rawValue === "false") {
          next[field.key] = rawValue === "true";
        } else {
          errors.push(`${field.key} must be a boolean.`);
          next[field.key] = Boolean(field.default);
        }
        break;
      }
      case "number": {
        const num = typeof rawValue === "number" ? rawValue : Number(rawValue);
        if (!Number.isFinite(num)) {
          errors.push(`${field.key} must be a finite number.`);
          next[field.key] = typeof field.default === "number" ? field.default : 0;
        } else {
          next[field.key] = num;
        }
        break;
      }
      case "select": {
        const value = typeof rawValue === "string" ? rawValue : String(rawValue ?? "");
        const allowed = field.options?.map((opt) => opt.value) ?? [];
        if (allowed.length > 0 && value.length > 0 && !allowed.includes(value)) {
          errors.push(`${field.key} must be one of: ${allowed.join(", ")}.`);
        } else if (field.required && value.length === 0) {
          errors.push(`${field.key} is required.`);
        }
        next[field.key] = value;
        break;
      }
      case "string-array": {
        if (Array.isArray(rawValue)) {
          next[field.key] = rawValue.map((item) => String(item).trim()).filter(Boolean);
        } else if (typeof rawValue === "string") {
          next[field.key] = rawValue
            .split(/[\n,]/u)
            .map((item) => item.trim())
            .filter(Boolean);
        } else {
          errors.push(`${field.key} must be a string array.`);
          next[field.key] = [];
        }
        break;
      }
    }
  }

  return { config: next, errors };
}

/** Masks password-typed config fields before returning config snapshots to UI or peers. */
export function redactPluginConfig(
  schema: ReadonlyArray<PluginConfigFieldSchema> | undefined,
  config: Readonly<Record<string, unknown>>,
): {
  readonly redacted: Record<string, unknown>;
  readonly configuredFields: ReadonlyArray<string>;
} {
  const passwordKeys = new Set(
    (schema ?? []).filter((f) => f.type === "password").map((f) => f.key),
  );
  const redacted: Record<string, unknown> = {};
  const configuredFields: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (passwordKeys.has(key)) {
      if (typeof value === "string" && value.length > 0) {
        configuredFields.push(key);
      }
      redacted[key] = "";
    } else {
      redacted[key] = value;
    }
  }
  return { redacted, configuredFields };
}
