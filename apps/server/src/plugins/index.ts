import * as Layer from "effect/Layer";

import * as PluginHost from "./PluginHost.ts";
import * as PluginMeshFederation from "./PluginMeshFederation.ts";
import * as PluginMcpBridge from "./PluginMcpBridge.ts";
import * as PluginsHttp from "./http.ts";

export * from "./contract.ts";
export { PluginHost, PluginHostError } from "./PluginHost.ts";
export { PluginMeshFederation } from "./PluginMeshFederation.ts";

export const layer = PluginMeshFederation.layer.pipe(Layer.provideMerge(PluginHost.layer));
export const httpLayer = PluginsHttp.layer;
export const mcpLayer = PluginMcpBridge.layer;
