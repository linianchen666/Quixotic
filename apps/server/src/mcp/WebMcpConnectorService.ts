import * as NodeOS from "node:os";

import {
  ProjectId,
  WEB_MCP_CONNECTOR_BASE_URL_MAX_LENGTH,
  WEB_MCP_CONNECTOR_PATH_PREFIX,
  type UpdateWebMcpConnectorInput,
  WebMcpConnectorAccessLevel,
  type WebMcpConnectorAuditEntry,
  type WebMcpConnectorAuditOutcome,
  type WebMcpConnectorConfig,
  type WebMcpConnectorState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const CONFIG_SECRET_NAME = "web-mcp-connector-config";
const TOKEN_SECRET_NAME = "web-mcp-connector-token";
const TOKEN_BYTES = 32;
const MAX_AUDIT_ENTRIES = 100;
const MAX_ALLOWED_PROJECTS = 200;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const StoredConfigSchema = Schema.fromJsonString(
  Schema.Struct({
    enabled: Schema.Boolean,
    accessLevel: WebMcpConnectorAccessLevel,
    publicBaseUrl: Schema.String,
    allowedProjectIds: Schema.Array(ProjectId),
    tokenUpdatedAt: Schema.NullOr(Schema.String),
    updatedAt: Schema.NullOr(Schema.String),
  }),
);
type StoredConfig = typeof StoredConfigSchema.Type;
const decodeStoredConfig = Schema.decodeUnknownEffect(StoredConfigSchema);
const encodeStoredConfig = Schema.encodeEffect(StoredConfigSchema);

const DEFAULT_STORED_CONFIG: StoredConfig = {
  enabled: false,
  accessLevel: "l2_read",
  publicBaseUrl: "",
  allowedProjectIds: [],
  tokenUpdatedAt: null,
  updatedAt: null,
};

export class WebMcpConnectorError extends Schema.TaggedError<
  WebMcpConnectorError,
  { readonly brand: unique symbol }
>()("WebMcpConnectorError", {
  status: Schema.Number,
  message: Schema.String,
}) {}

export interface WebMcpAuthenticatedConnector {
  readonly accessLevel: WebMcpConnectorAccessLevel;
  readonly allowedProjectIds: ReadonlySet<ProjectId>;
  readonly sessionId: string;
}

export interface WebMcpAuditRecordInput {
  readonly tool: string;
  readonly projectId: string | null;
  readonly summary: string;
  readonly outcome: WebMcpConnectorAuditOutcome;
  readonly durationMs: number;
}

const storageFailure = () =>
  new WebMcpConnectorError({
    status: 500,
    message: "Could not access Web MCP connector settings on this host.",
  });

const badRequest = (message: string) => new WebMcpConnectorError({ status: 400, message });

function constantTimeEquals(left: string, right: string): boolean {
  const leftBuf = textEncoder.encode(left);
  const rightBuf = textEncoder.encode(right);
  if (leftBuf.byteLength !== rightBuf.byteLength || leftBuf.byteLength === 0) return false;
  let diff = 0;
  for (let index = 0; index < leftBuf.byteLength; index += 1) {
    diff |= leftBuf[index]! ^ rightBuf[index]!;
  }
  return diff === 0;
}

export function normalizePublicBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.length > WEB_MCP_CONNECTOR_BASE_URL_MAX_LENGTH) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/u, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

export function extractWebMcpPathToken(rawUrl: string): string | undefined {
  const pathname = rawUrl.split("?", 1)[0] ?? "";
  if (!pathname.startsWith(WEB_MCP_CONNECTOR_PATH_PREFIX)) return undefined;
  const remainder = pathname.slice(WEB_MCP_CONNECTOR_PATH_PREFIX.length).replace(/\/+$/u, "");
  if (remainder.length === 0 || remainder.includes("/")) return undefined;
  try {
    const decoded = decodeURIComponent(remainder).trim();
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

const ALLOWED_ENV_EXAMPLES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);

const SENSITIVE_EXACT_NAMES = new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".htpasswd",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials.json",
  "application_default_credentials.json",
]);

const SENSITIVE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".kdbx"];

const SENSITIVE_HOME_SUBDIRS = [
  [".t3", "secrets"],
  [".t3", "userdata", "secrets"],
  [".t3", "userdata", "providers"],
  [".t3", "userdata", "settings.json"],
  [".t3", "userdata", "state.sqlite"],
  [".ssh"],
  [".aws"],
  [".gnupg"],
  [".config", "gcloud"],
  [".codex", "auth.json"],
];

function isNormalizedInside(parent: string, candidate: string): boolean {
  const cleanParent = parent.replaceAll("\\", "/").replace(/\/+$/u, "");
  const cleanCandidate = candidate.replaceAll("\\", "/").replace(/\/+$/u, "");
  return cleanCandidate === cleanParent || cleanCandidate.startsWith(`${cleanParent}/`);
}

function isPathInside(pathApi: Path.Path, parent: string, candidate: string): boolean {
  const rel = pathApi.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !pathApi.isAbsolute(rel));
}

export function isSensitiveWorkspacePath(relativePath: string, absolutePath?: string): boolean {
  const normalizedRel = relativePath.replaceAll("\\", "/").replace(/^\/+/u, "");
  const segments = normalizedRel.split("/").filter(Boolean);
  const lowerSegments = segments.map((segment) => segment.toLowerCase());

  if (lowerSegments[0] === ".git" && lowerSegments[1] === "config") return true;

  for (const segment of lowerSegments) {
    if (segment === ".env") return true;
    if (segment.startsWith(".env.") && !ALLOWED_ENV_EXAMPLES.has(segment)) return true;
    if (SENSITIVE_EXACT_NAMES.has(segment)) return true;
    if (segment.startsWith("id_rsa.") || segment.startsWith("id_ed25519.")) return true;
    if (SENSITIVE_EXTENSIONS.some((ext) => segment.endsWith(ext))) return true;
  }

  if (absolutePath) {
    const homeDir = NodeOS.homedir().replaceAll("\\", "/").replace(/\/+$/u, "");
    for (const parts of SENSITIVE_HOME_SUBDIRS) {
      const sensitiveRoot = `${homeDir}/${parts.join("/")}`;
      if (isNormalizedInside(sensitiveRoot, absolutePath)) return true;
    }
  }

  return false;
}

export interface SandboxedWorkspacePathResult {
  readonly realWorkspaceRoot: string;
  readonly absolutePath: string;
  readonly relativePath: string;
}

export const resolveSandboxedWorkspacePath = Effect.fn(
  "WebMcpConnectorService.resolveSandboxedWorkspacePath",
)(function* (
  workspaceRoot: string,
  requestedPath = "",
  options: { readonly mustExist?: boolean } = {},
): Effect.fn.Return<
  SandboxedWorkspacePathResult,
  WebMcpConnectorError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const trimmed = requestedPath.trim();
  if (trimmed.includes("\0")) {
    return yield* badRequest("Path must not contain null bytes.");
  }

  const realWorkspaceRoot = yield* fs
    .realPath(workspaceRoot)
    .pipe(Effect.mapError(() => badRequest("Authorized project workspace does not exist.")));

  const candidate =
    trimmed.length === 0 || trimmed === "."
      ? realWorkspaceRoot
      : pathApi.isAbsolute(trimmed)
        ? pathApi.resolve(trimmed)
        : pathApi.resolve(realWorkspaceRoot, trimmed);

  if (!isPathInside(pathApi, realWorkspaceRoot, candidate)) {
    return yield* badRequest("Path escapes the authorized project workspace.");
  }

  let checkedPath = candidate;
  while (true) {
    const realCheckedOption = yield* fs.realPath(checkedPath).pipe(Effect.option);
    if (Option.isSome(realCheckedOption)) {
      const realChecked = realCheckedOption.value;
      if (!isPathInside(pathApi, realWorkspaceRoot, realChecked)) {
        return yield* badRequest("Path resolves outside the authorized project workspace.");
      }
      const tail = pathApi.relative(checkedPath, candidate);
      const finalAbsolute = tail ? pathApi.join(realChecked, tail) : realChecked;
      if (!isPathInside(pathApi, realWorkspaceRoot, finalAbsolute)) {
        return yield* badRequest("Path resolves outside the authorized project workspace.");
      }
      const relativePath = pathApi.relative(realWorkspaceRoot, finalAbsolute).replaceAll("\\", "/");
      if (isSensitiveWorkspacePath(relativePath, finalAbsolute)) {
        return yield* badRequest("Access to sensitive credential or environment files is blocked.");
      }
      if (options.mustExist && checkedPath !== candidate) {
        return yield* badRequest(`Path not found: ${trimmed || "."}`);
      }
      return {
        realWorkspaceRoot,
        absolutePath: finalAbsolute,
        relativePath,
      };
    }

    if (options.mustExist) {
      return yield* badRequest(`Path not found: ${trimmed || "."}`);
    }
    const parent = pathApi.dirname(checkedPath);
    if (parent === checkedPath) {
      return yield* badRequest("Path resolves outside the authorized project workspace.");
    }
    checkedPath = parent;
  }
});

const SENSITIVE_ENV_KEY_PATTERN =
  /^(?:T3_|AWS_|GOOGLE_APPLICATION_CREDENTIALS|GCP_|OPENAI_|ANTHROPIC_|GEMINI_|CLAUDE_|CODEX_|GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN)|(?:_TOKEN|_SECRET|_KEY|_PASSWORD|_PASS|_CREDENTIAL|_CREDENTIALS)$/iu;

export function sanitizeCommandEnv(sourceEnv: NodeJS.ProcessEnv): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEY_PATTERN.test(key)) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

export class WebMcpConnectorService extends Context.Service<
  WebMcpConnectorService,
  {
    readonly getState: (
      fallbackOrigin?: string,
    ) => Effect.Effect<WebMcpConnectorState, WebMcpConnectorError>;
    readonly update: (
      input: UpdateWebMcpConnectorInput,
      fallbackOrigin?: string,
    ) => Effect.Effect<WebMcpConnectorState, WebMcpConnectorError>;
    readonly rotateToken: (
      fallbackOrigin?: string,
    ) => Effect.Effect<WebMcpConnectorState, WebMcpConnectorError>;
    readonly clearAudit: () => Effect.Effect<void>;
    readonly recordAudit: (entry: WebMcpAuditRecordInput) => Effect.Effect<void>;
    readonly authenticatePathToken: (
      token: string,
    ) => Effect.Effect<WebMcpAuthenticatedConnector | undefined>;
  }
>()("quixotic-cli/mcp/WebMcpConnectorService") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);
  const auditRef = yield* Ref.make<ReadonlyArray<WebMcpConnectorAuditEntry>>([]);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const readConfig = (): Effect.Effect<StoredConfig, WebMcpConnectorError> =>
    store.get(CONFIG_SECRET_NAME).pipe(
      Effect.flatMap((bytes) =>
        Option.isNone(bytes)
          ? Effect.succeed(DEFAULT_STORED_CONFIG)
          : decodeStoredConfig(textDecoder.decode(bytes.value)),
      ),
      Effect.mapError(storageFailure),
    );

  const writeConfig = (config: StoredConfig): Effect.Effect<void, WebMcpConnectorError> =>
    encodeStoredConfig(config).pipe(
      Effect.flatMap((encoded) => store.set(CONFIG_SECRET_NAME, textEncoder.encode(encoded))),
      Effect.mapError(storageFailure),
    );

  const readToken = (): Effect.Effect<string | null, WebMcpConnectorError> =>
    store.get(TOKEN_SECRET_NAME).pipe(
      Effect.map((bytes) =>
        Option.isNone(bytes) ? null : textDecoder.decode(bytes.value).trim() || null,
      ),
      Effect.mapError(storageFailure),
    );

  const mintToken = (): Effect.Effect<string, WebMcpConnectorError> =>
    random.randomBytes(TOKEN_BYTES).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.tap((token) => store.set(TOKEN_SECRET_NAME, textEncoder.encode(token))),
      Effect.mapError(storageFailure),
    );

  const buildState = Effect.fnUntraced(function* (
    stored: StoredConfig,
    token: string | null,
    fallbackOrigin?: string,
  ): Effect.fn.Return<WebMcpConnectorState> {
    const base = stored.publicBaseUrl || fallbackOrigin?.replace(/\/+$/u, "") || "";
    const config: WebMcpConnectorConfig = {
      enabled: stored.enabled,
      accessLevel: stored.accessLevel,
      publicBaseUrl: stored.publicBaseUrl,
      allowedProjectIds: [...stored.allowedProjectIds],
      hasToken: token !== null,
      tokenUpdatedAt: stored.tokenUpdatedAt,
      updatedAt: stored.updatedAt,
    };
    const connectorUrl =
      stored.enabled && token !== null && base.length > 0
        ? `${base}${WEB_MCP_CONNECTOR_PATH_PREFIX}${token}`
        : null;
    const oauthMcpUrl = base.length > 0 ? `${base}/mcp` : null;
    const audit = yield* Ref.get(auditRef);
    return {
      config,
      connectorUrl,
      oauthMcpUrl,
      audit: [...audit],
    };
  });

  const getState: WebMcpConnectorService["Service"]["getState"] = Effect.fn(
    "WebMcpConnectorService.getState",
  )(function* (fallbackOrigin) {
    const stored = yield* readConfig();
    const token = yield* readToken();
    return yield* buildState(stored, token, fallbackOrigin);
  }, lock.withPermits(1));

  const update: WebMcpConnectorService["Service"]["update"] = Effect.fn(
    "WebMcpConnectorService.update",
  )(function* (input, fallbackOrigin) {
    const current = yield* readConfig();
    let publicBaseUrl = current.publicBaseUrl;
    if (input.publicBaseUrl !== undefined) {
      const normalized = normalizePublicBaseUrl(input.publicBaseUrl);
      if (normalized === null) {
        return yield* badRequest(
          "Enter a valid http:// or https:// base URL without query parameters.",
        );
      }
      publicBaseUrl = normalized;
    }

    let allowedProjectIds = current.allowedProjectIds;
    if (input.allowedProjectIds !== undefined) {
      const unique = Array.from(new Set(input.allowedProjectIds));
      if (unique.length > MAX_ALLOWED_PROJECTS) {
        return yield* badRequest(`At most ${MAX_ALLOWED_PROJECTS} projects may be authorized.`);
      }
      allowedProjectIds = unique;
    }

    const enabled = input.enabled ?? current.enabled;
    const accessLevel = input.accessLevel ?? current.accessLevel;
    const timestamp = yield* nowIso;
    let token = yield* readToken();
    let tokenUpdatedAt = current.tokenUpdatedAt;
    if (enabled && token === null) {
      token = yield* mintToken();
      tokenUpdatedAt = timestamp;
    }

    const next: StoredConfig = {
      enabled,
      accessLevel,
      publicBaseUrl,
      allowedProjectIds,
      tokenUpdatedAt,
      updatedAt: timestamp,
    };
    yield* writeConfig(next);
    return yield* buildState(next, token, fallbackOrigin);
  }, lock.withPermits(1));

  const rotateToken: WebMcpConnectorService["Service"]["rotateToken"] = Effect.fn(
    "WebMcpConnectorService.rotateToken",
  )(function* (fallbackOrigin) {
    const current = yield* readConfig();
    const timestamp = yield* nowIso;
    const token = yield* mintToken();
    const next: StoredConfig = {
      ...current,
      tokenUpdatedAt: timestamp,
      updatedAt: timestamp,
    };
    yield* writeConfig(next);
    return yield* buildState(next, token, fallbackOrigin);
  }, lock.withPermits(1));

  const clearAudit: WebMcpConnectorService["Service"]["clearAudit"] = () => Ref.set(auditRef, []);

  const recordAudit: WebMcpConnectorService["Service"]["recordAudit"] = Effect.fnUntraced(
    function* (input) {
      const idBytes = yield* random
        .randomBytes(8)
        .pipe(Effect.orElseSucceed(() => new Uint8Array(8)));
      const entry: WebMcpConnectorAuditEntry = {
        id: Buffer.from(idBytes).toString("hex"),
        timestamp: yield* nowIso,
        tool: input.tool,
        projectId: input.projectId,
        summary: input.summary.slice(0, 240),
        outcome: input.outcome,
        durationMs: Math.max(0, Math.round(input.durationMs)),
      };
      yield* Ref.update(auditRef, (entries) => [entry, ...entries].slice(0, MAX_AUDIT_ENTRIES));
    },
  );

  const authenticatePathToken: WebMcpConnectorService["Service"]["authenticatePathToken"] =
    Effect.fn("WebMcpConnectorService.authenticatePathToken")(function* (candidateToken) {
      if (candidateToken.trim().length === 0) return undefined;
      const stored = yield* readConfig().pipe(Effect.orElseSucceed(() => DEFAULT_STORED_CONFIG));
      if (!stored.enabled) return undefined;
      const token = yield* readToken().pipe(Effect.orElseSucceed(() => null));
      if (token === null) return undefined;
      if (!constantTimeEquals(candidateToken, token)) return undefined;
      return {
        accessLevel: stored.accessLevel,
        allowedProjectIds: new Set(stored.allowedProjectIds),
        sessionId: "web-mcp-connector",
      };
    });

  return WebMcpConnectorService.of({
    getState,
    update,
    rotateToken,
    clearAudit,
    recordAudit,
    authenticatePathToken,
  });
});

export const layer = Layer.effect(WebMcpConnectorService, make);
