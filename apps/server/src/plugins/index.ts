import * as Layer from "effect/Layer";

import * as PluginHost from "./PluginHost.ts";
import * as PluginMeshFederation from "./PluginMeshFederation.ts";
import * as PluginsHttp from "./http.ts";

export * from "./contract.ts";
export { PluginHostError } from "./PluginHost.ts";

export const layer = PluginMeshFederation.layer.pipe(Layer.provideMerge(PluginHost.layer));
export const httpLayer = PluginsHttp.layer;
