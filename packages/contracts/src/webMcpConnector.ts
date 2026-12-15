import * as Schema from "effect/Schema";

import { ProjectId } from "./baseSchemas.ts";

export const WEB_MCP_CONNECTOR_BASE_URL_MAX_LENGTH = 512;
export const WEB_MCP_CONNECTOR_PATH_PREFIX = "/mcp/k/";

export const WebMcpConnectorAccessLevel = Schema.Literals([
  "l1_orchestrate",
  "l2_read",
  "l3_write_exec",
]);
export type WebMcpConnectorAccessLevel = typeof WebMcpConnectorAccessLevel.Type;

const webMcpAccessLevelRank: Record<WebMcpConnectorAccessLevel, number> = {
  l1_orchestrate: 1,
  l2_read: 2,
  l3_write_exec: 3,
};

export function satisfiesWebMcpAccessLevel(
  actual: WebMcpConnectorAccessLevel,
  required: WebMcpConnectorAccessLevel,
): boolean {
  return webMcpAccessLevelRank[actual] >= webMcpAccessLevelRank[required];
}

export const WebMcpConnectorConfig = Schema.Struct({
  enabled: Schema.Boolean,
  accessLevel: WebMcpConnectorAccessLevel,
  publicBaseUrl: Schema.String,
  allowedProjectIds: Schema.Array(ProjectId),
  hasToken: Schema.Boolean,
  tokenUpdatedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
});
export type WebMcpConnectorConfig = typeof WebMcpConnectorConfig.Type;

export const WebMcpConnectorAuditOutcome = Schema.Literals(["ok", "denied", "error"]);
export type WebMcpConnectorAuditOutcome = typeof WebMcpConnectorAuditOutcome.Type;

export const WebMcpConnectorAuditEntry = Schema.Struct({
  id: Schema.String,
  timestamp: Schema.String,
  tool: Schema.String,
  projectId: Schema.NullOr(Schema.String),
  summary: Schema.String,
  outcome: WebMcpConnectorAuditOutcome,
  durationMs: Schema.Number,
});
export type WebMcpConnectorAuditEntry = typeof WebMcpConnectorAuditEntry.Type;

export const WebMcpConnectorState = Schema.Struct({
  config: WebMcpConnectorConfig,
  /** Full connector URL (`<base>/mcp/k/<token>`) when enabled and token exists; otherwise null. */
  connectorUrl: Schema.NullOr(Schema.String),
  /** OAuth MCP endpoint URL (`<base>/mcp`) when publicBaseUrl or request origin is available. */
  oauthMcpUrl: Schema.NullOr(Schema.String),
  audit: Schema.Array(WebMcpConnectorAuditEntry),
});
export type WebMcpConnectorState = typeof WebMcpConnectorState.Type;

export const UpdateWebMcpConnectorInput = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  accessLevel: Schema.optionalKey(WebMcpConnectorAccessLevel),
  publicBaseUrl: Schema.optionalKey(Schema.String),
  allowedProjectIds: Schema.optionalKey(Schema.Array(ProjectId)),
});
export type UpdateWebMcpConnectorInput = typeof UpdateWebMcpConnectorInput.Type;
