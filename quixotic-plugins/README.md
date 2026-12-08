# Quixotic Runtime Plugins (`quixotic-plugins/`)

Quixotic includes a lightweight, hot-reloadable plugin kernel (`apps/server/src/plugins/`) designed so small integrations evolve independently of upstream `t3code` merges and full platform rebuilds.

## Runtime Directory Layout

At runtime, Quixotic loads plugins from `~/.t3/plugins/<plugin-id>/` (or `$QUIXOTIC_PLUGINS_DIR/<plugin-id>/`):

```text
~/.t3/plugins/
├── host-config.json          # Host federation & enablement state (mode 0600)
└── <plugin-id>/
    ├── plugin.json           # Manifest (apiVersion: 1)
    ├── entry.mjs             # ESM entry exporting { start, onConfigChange?, stop? } (type: "module")
    └── config.json           # Persisted per-machine configuration (preserved across upgrades, mode 0600)
```

## Plugin Types

1. **`module` plugins**: ESM modules using only Node built-ins plus the injected frozen `PluginContext` (`apiVersion: 1`):
   - `registerMcpTool(def, handler)` / `unregisterMcpTool(name)` (exposed to all AI providers via deferred `tool_search` / `tool_call`)
   - `registerRoute(method, subpath, handler)` (mounted at `/api/plugins/<id>/routes/*`)
   - `registerAction(actionId, handler)` (buttons in Settings → Plugins)
   - `spawnSidecar(spec)` (supervised child process with stdin secret delivery and backoff restarts)
   - `createMcpClient(options)` (Streamable HTTP JSON+SSE and stdio MCP client)
   - `setStatus(patch)`
2. **`mcp-proxy` declarative plugins**: Zero-code `plugin.json` wrapping any local stdio or HTTP MCP server (supporting `${config.<key>}` interpolation and `toolPrefix`).

## EasyTier Mesh Federation

When `meshShare: true` is enabled for a plugin on a host node (for example `linux-box`), peer Quixotic servers on the same EasyTier mesh automatically discover it via `GET /api/plugins/mesh/catalog`, mount its MCP tools on demand, and proxy calls over EasyTier using existing mesh Bearer authentication.

## Available Plugins

| Plugin ID           | Prefix      | Mesh Share Default   | Description                                                                                                                                           |
| ------------------- | ----------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentero-research` | `research_` | `true`               | Local-first academic literature vault powered by `agentero-cli` (PDF reading, notes, annotations, arXiv/DOI import).                                  |
| `context7-docs`     | `context7_` | `true`               | Live official library & framework docs via Upstash Context7 MCP (`https://mcp.context7.com/mcp`, free without key, optional `apiKey`).                |
| `agy-fast`          | `fast_`     | `false` (local-only) | Zero-dependency batch code search, multi-file edits, slice reading, outlines, and parallel check runner (MIT, vendored from `INK-Q/agy-fast` v0.3.4). |
