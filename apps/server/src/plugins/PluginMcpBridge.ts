/* oxlint-disable t3code/no-raw-mcp-registration -- Dynamic runtime plugin tools enforce McpInvocationContext.hiddenFromOutsideClients and host mesh-share policies. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PluginHost from "./PluginHost.ts";
import * as PluginMeshFederation from "./PluginMeshFederation.ts";
import type { PluginExposedToolEntry, PluginToolCallResult } from "./contract.ts";

function toMcpCallToolResult(result: PluginToolCallResult): McpSchema.CallToolResult {
  const content: Array<
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "image"; readonly data: Uint8Array; readonly mimeType: string }
  > = [];
  for (const part of result.content) {
    if (part.type === "text") {
      content.push({ type: "text", text: part.text });
    } else if (part.type === "image") {
      content.push({
        type: "image",
        data: new Uint8Array(Buffer.from(part.data, "base64")),
        mimeType: part.mimeType,
      });
    }
  }
  if (content.length === 0 && result.structuredContent !== undefined) {
    content.push({ type: "text", text: JSON.stringify(result.structuredContent) });
  }
  return new McpSchema.CallToolResult({
    isError: result.isError === true,
    content,
    ...(result.structuredContent !== undefined
      ? { structuredContent: result.structuredContent }
      : {}),
  });
}

function errorCallToolResult(message: string): McpSchema.CallToolResult {
  return new McpSchema.CallToolResult({
    isError: true,
    content: [{ type: "text", text: message }],
  });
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

/**
 * Strips JSON Schema 2020-12 combinators/conditionals (`allOf`/`oneOf`/`not`/`if`/`then`/
 * `dependentRequired`, array `type`, non-string `enum`) that OpenAI Responses API / Gemini reject
 * with HTTP 400 on function tool declarations. The upstream plugin still enforces full validation.
 */
export function sanitizePluginToolInputSchema(
  schema: unknown,
  isRoot = true,
): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return isRoot ? { type: "object", properties: {} } : {};
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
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
      const types = value.filter((item): item is string => typeof item === "string");
      const nonNull = types.filter((item) => item !== "null");
      if (nonNull.length === 1) {
        out.type = nonNull[0];
      } else if (types.length > 1) {
        out.anyOf = types.map((item) => ({ type: item }));
      }
      continue;
    }
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      const nextProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        nextProps[propName] = sanitizePluginToolInputSchema(propSchema, false);
      }
      out.properties = nextProps;
      continue;
    }
    if (key === "items") {
      out.items = Array.isArray(value)
        ? value.map((item) => sanitizePluginToolInputSchema(item, false))
        : sanitizePluginToolInputSchema(value, false);
      continue;
    }
    if (key === "anyOf" && Array.isArray(value)) {
      out.anyOf = value.map((branch) => sanitizePluginToolInputSchema(branch, false));
      continue;
    }
    if (
      key === "additionalProperties" &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      out.additionalProperties = sanitizePluginToolInputSchema(value, false);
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

function toolSignature(
  entry: PluginExposedToolEntry,
  sanitizedSchema: Record<string, unknown>,
): string {
  return JSON.stringify({
    description: entry.definition.description,
    inputSchema: sanitizedSchema,
    annotations: entry.definition.annotations ?? null,
  });
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const hostOpt = yield* Effect.serviceOption(PluginHost.PluginHost);
    if (Option.isNone(hostOpt)) {
      return;
    }
    const host = hostOpt.value;
    const federationOpt = yield* Effect.serviceOption(PluginMeshFederation.PluginMeshFederation);
    const server = yield* McpServer.McpServer;

    const activeTools = new Map<string, PluginExposedToolEntry>();
    const registeredSignatures = new Map<string, string>();
    const lastAdvertisedNamesRef = yield* Ref.make<string>("");

    const syncTools = Effect.fn("PluginMcpBridge.syncTools")(function* () {
      const localTools = yield* host.listLocalExposedTools();
      const federatedTools = Option.isSome(federationOpt)
        ? yield* federationOpt.value.listFederatedExposedTools()
        : [];

      const merged = new Map<string, PluginExposedToolEntry>();
      for (const tool of localTools) {
        if (!merged.has(tool.toolName)) {
          merged.set(tool.toolName, tool);
        }
      }
      for (const tool of federatedTools) {
        if (!merged.has(tool.toolName)) {
          merged.set(tool.toolName, tool);
        }
      }

      activeTools.clear();
      for (const [name, entry] of merged) {
        activeTools.set(name, entry);
      }

      let changedRegistration = false;
      for (const [toolName, entry] of merged) {
        const sanitizedSchema = sanitizePluginToolInputSchema(entry.definition.inputSchema);
        const nextSig = toolSignature(entry, sanitizedSchema);
        if (registeredSignatures.get(toolName) === nextSig) {
          continue;
        }
        registeredSignatures.set(toolName, nextSig);
        changedRegistration = true;

        const annotations = Context.make(
          McpSchema.EnabledWhen,
          () => activeTools.has(toolName) && McpInvocationContext.hiddenFromOutsideClients(),
        );
        yield* server.addTool({
          tool: new McpSchema.Tool({
            name: toolName,
            description: entry.definition.description,
            inputSchema: sanitizedSchema,
            ...(entry.definition.annotations ? { annotations: entry.definition.annotations } : {}),
          }),
          annotations,
          handle: (payload) =>
            Effect.withFiber((fiber) => {
              const scope = Context.getOrUndefined(
                fiber.context,
                McpInvocationContext.McpInvocationContext,
              );
              if (scope?.thread === undefined) {
                return Effect.fail(
                  new McpSchema.InvalidParams({
                    message: `Tool '${toolName}' requires an active Quixotic thread session.`,
                  }),
                );
              }
              const currentEntry = activeTools.get(toolName);
              if (!currentEntry) {
                return Effect.fail(
                  new McpSchema.InvalidParams({
                    message: `Plugin tool '${toolName}' is currently disabled or unavailable.`,
                  }),
                );
              }
              const args =
                payload && typeof payload === "object" && !Array.isArray(payload)
                  ? (payload as Record<string, unknown>)
                  : {};

              if (currentEntry.source === "local") {
                return host.callTool(currentEntry.pluginId, toolName, args).pipe(
                  Effect.map(toMcpCallToolResult),
                  Effect.catch((error) => Effect.succeed(errorCallToolResult(error.message))),
                );
              }
              if (Option.isNone(federationOpt) || !currentEntry.peerEnvironmentId) {
                return Effect.succeed(
                  errorCallToolResult(`Remote EasyTier plugin tool '${toolName}' is unavailable.`),
                );
              }
              return federationOpt.value
                .callFederatedTool(
                  currentEntry.peerEnvironmentId,
                  currentEntry.pluginId,
                  toolName,
                  args,
                )
                .pipe(
                  Effect.map(toMcpCallToolResult),
                  Effect.catch((error) => Effect.succeed(errorCallToolResult(error.message))),
                );
            }),
        });
      }

      const sortedNames = [...activeTools.keys()].toSorted().join(",");
      const prevNames = yield* Ref.getAndSet(lastAdvertisedNamesRef, sortedNames);
      if (changedRegistration || prevNames !== sortedNames) {
        yield* server.notifications["notifications/tools/list_changed"]({}).pipe(Effect.ignore);
      }
    });

    const changeStream = Option.isSome(federationOpt)
      ? Stream.merge(host.changes, federationOpt.value.changes)
      : host.changes;

    yield* Stream.runForEach(changeStream, () => syncTools().pipe(Effect.ignore)).pipe(
      Effect.forkScoped,
    );

    yield* syncTools().pipe(Effect.ignore);
  }),
);
