import type { PreparedHttpAuthorization } from "@t3tools/client-runtime/connection";
import { AuthAccessWriteScope, AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";
import { ChevronDownIcon, RefreshCwIcon, RotateCwIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { getI18nSnapshot, subscribeI18n } from "~/i18n/runtime";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { LocalUiExtensionsSection } from "./LocalUiExtensionsSection";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type LocalizedText = string | Readonly<Record<string, string>>;

interface ConfigSelectOption {
  readonly value: string;
  readonly label: LocalizedText;
}

interface ConfigFieldSchema {
  readonly key: string;
  readonly type: "string" | "path" | "boolean" | "number" | "select" | "password" | "string-array";
  readonly label: LocalizedText;
  readonly description?: LocalizedText;
  readonly default?: unknown;
  readonly required?: boolean;
  readonly placeholder?: LocalizedText;
  readonly options?: ReadonlyArray<ConfigSelectOption>;
}

interface PluginActionManifest {
  readonly id: string;
  readonly label: LocalizedText;
  readonly description?: LocalizedText;
  readonly variant?: "default" | "outline" | "destructive";
}

interface PluginManifest {
  readonly id: string;
  readonly version: string;
  readonly apiVersion: number;
  readonly type: "module" | "mcp-proxy";
  readonly displayName: LocalizedText;
  readonly description?: LocalizedText;
  readonly toolPrefix?: string;
  readonly defaultEnabled?: boolean;
  readonly defaultMeshShare?: boolean;
  readonly localOnly?: boolean;
  readonly configSchema?: ReadonlyArray<ConfigFieldSchema>;
  readonly actions?: ReadonlyArray<PluginActionManifest>;
}

type PluginLifecycleState = "disabled" | "starting" | "running" | "error";

interface PluginToolSummary {
  readonly name: string;
  readonly description: string;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
  };
}

interface PluginRuntimeSnapshot {
  readonly id: string;
  readonly manifest: PluginManifest;
  readonly enabled: boolean;
  readonly meshShare: boolean;
  readonly state: PluginLifecycleState;
  readonly summary: LocalizedText | null;
  readonly runtimeVersion: string | null;
  readonly lastError: string | null;
  readonly config: Readonly<Record<string, unknown>>;
  readonly configuredFields: ReadonlyArray<string>;
  readonly tools: ReadonlyArray<PluginToolSummary>;
}

interface FederatedPluginSnapshot {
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
  readonly tools: ReadonlyArray<PluginToolSummary>;
  readonly shadowedByLocal: boolean;
  readonly enabled: boolean;
}

interface PluginHostConfig {
  readonly meshFederationEnabled: boolean;
  readonly enabledPlugins: Readonly<Record<string, boolean>>;
  readonly meshShareOverrides: Readonly<Record<string, boolean>>;
  readonly disabledFederatedPlugins: Readonly<Record<string, boolean>>;
}

interface PluginsOverviewResponse {
  readonly pluginsDir: string;
  readonly hostConfig: PluginHostConfig;
  readonly localPlugins: ReadonlyArray<PluginRuntimeSnapshot>;
  readonly federatedPlugins: ReadonlyArray<FederatedPluginSnapshot>;
}

function extractBearerToken(
  httpAuthorization: PreparedHttpAuthorization | null,
): string | undefined {
  return httpAuthorization?._tag === "Bearer" ? httpAuthorization.token : undefined;
}

function resolveLocalizedText(value: LocalizedText | null | undefined, locale: string): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Object.hasOwn(value, locale) && value[locale]) {
    return value[locale]!;
  }
  const base = locale.split("-", 1)[0] ?? "";
  if (base && Object.hasOwn(value, base) && value[base]) {
    return value[base]!;
  }
  if (Object.hasOwn(value, "en") && value.en) {
    return value.en;
  }
  for (const candidate of Object.values(value)) {
    if (candidate) return candidate;
  }
  return "";
}

async function requestPluginsApi<T>(input: {
  readonly httpBaseUrl: string;
  readonly bearerToken: string | undefined;
  readonly path: string;
  readonly method?: "GET" | "POST" | "PUT" | "DELETE";
  readonly body?: unknown;
}): Promise<T> {
  const base = input.httpBaseUrl.replace(/\/+$/u, "");
  const headers: Record<string, string> = {};
  if (input.bearerToken) {
    headers.authorization = `Bearer ${input.bearerToken}`;
  }
  if (input.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const response = await globalThis.fetch(`${base}${input.path}`, {
    method: input.method ?? "GET",
    credentials: input.bearerToken ? "omit" : "include",
    headers,
    ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
  });
  if (response.status === 204) {
    return undefined as T;
  }
  const text = await response.text();
  let parsed: unknown = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { message: text };
    }
  }
  if (!response.ok) {
    const errMsg =
      parsed &&
      typeof parsed === "object" &&
      "message" in parsed &&
      typeof parsed.message === "string"
        ? parsed.message
        : `HTTP ${response.status}`;
    throw new Error(errMsg);
  }
  return parsed as T;
}

function stateDotClassName(state: PluginLifecycleState): string {
  switch (state) {
    case "running":
      return "bg-success";
    case "starting":
      return "bg-warning";
    case "error":
      return "bg-destructive";
    case "disabled":
      return "bg-muted-foreground/40";
  }
}

function PluginStateLabel({ state }: { readonly state: PluginLifecycleState }) {
  const gt = useGT();
  switch (state) {
    case "running":
      return <>{gt("Running")}</>;
    case "starting":
      return <>{gt("Starting")}</>;
    case "error":
      return <>{gt("Error")}</>;
    case "disabled":
      return <>{gt("Disabled")}</>;
  }
}

function LocalPluginCard({
  plugin,
  locale,
  httpBaseUrl,
  bearerToken,
  canWriteAccess,
  canOperate,
  onOverviewRefresh,
  onRequestUninstall,
}: {
  readonly plugin: PluginRuntimeSnapshot;
  readonly locale: string;
  readonly httpBaseUrl: string;
  readonly bearerToken: string | undefined;
  readonly canWriteAccess: boolean;
  readonly canOperate: boolean;
  readonly onOverviewRefresh: () => Promise<void>;
  readonly onRequestUninstall: (plugin: PluginRuntimeSnapshot) => void;
}) {
  const gt = useGT();
  const [configDraft, setConfigDraft] = useState<Record<string, unknown>>(() => ({
    ...plugin.config,
  }));
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionOutput, setActionOutput] = useState<string | null>(null);
  const [toolsOpen, setToolsOpen] = useState(false);

  const schemaFields = plugin.manifest.configSchema ?? [];
  const actions = plugin.manifest.actions ?? [];
  const configuredPasswordSet = new Set(plugin.configuredFields);

  const runPluginMutation = async (label: string, fn: () => Promise<void>) => {
    if (busyAction !== null) return;
    setBusyAction(label);
    await (async () => {
      try {
        await fn();
        await onOverviewRefresh();
      } catch (cause) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Plugin operation failed"),
            description: cause instanceof Error ? cause.message : String(cause),
          }),
        );
      }
    })().finally(() => {
      setBusyAction(null);
    });
  };

  const handleToggleEnabled = (checked: boolean) =>
    void runPluginMutation("toggle", async () => {
      await requestPluginsApi({
        httpBaseUrl,
        bearerToken,
        method: "POST",
        path: `/api/plugins/${encodeURIComponent(plugin.id)}/${checked ? "enable" : "disable"}`,
      });
    });

  const handleToggleMeshShare = (checked: boolean) =>
    void runPluginMutation("meshShare", async () => {
      await requestPluginsApi({
        httpBaseUrl,
        bearerToken,
        method: "PUT",
        path: `/api/plugins/${encodeURIComponent(plugin.id)}/mesh-share`,
        body: { meshShare: checked },
      });
    });

  const handleReload = () =>
    void runPluginMutation("reload", async () => {
      await requestPluginsApi({
        httpBaseUrl,
        bearerToken,
        method: "POST",
        path: `/api/plugins/${encodeURIComponent(plugin.id)}/reload`,
      });
      toastManager.add({
        type: "success",
        title: gt("Plugin reloaded"),
      });
    });

  const handleSaveConfig = () =>
    void runPluginMutation("saveConfig", async () => {
      await requestPluginsApi({
        httpBaseUrl,
        bearerToken,
        method: "PUT",
        path: `/api/plugins/${encodeURIComponent(plugin.id)}/config`,
        body: configDraft,
      });
      toastManager.add({
        type: "success",
        title: gt("Plugin configuration saved"),
      });
    });

  const handleRunAction = (action: PluginActionManifest) =>
    void runPluginMutation(`action:${action.id}`, async () => {
      const result = await requestPluginsApi<Record<string, unknown>>({
        httpBaseUrl,
        bearerToken,
        method: "POST",
        path: `/api/plugins/${encodeURIComponent(plugin.id)}/actions/${encodeURIComponent(action.id)}`,
        body: {},
      });
      const summary =
        typeof result.message === "string"
          ? result.message
          : typeof result.summary === "string"
            ? result.summary
            : JSON.stringify(result);
      setActionOutput(summary);
      toastManager.add({
        type: "success",
        title: resolveLocalizedText(action.label, locale),
        description: summary,
      });
    });

  const displayName = resolveLocalizedText(plugin.manifest.displayName, locale) || plugin.id;
  const description = resolveLocalizedText(plugin.manifest.description, locale);
  const summaryText = resolveLocalizedText(plugin.summary, locale);

  return (
    <div className="space-y-3 border-t border-border/50 px-3 py-3 sm:px-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ConnectionStatusDot dotClassName={stateDotClassName(plugin.state)} />
            <span className="text-sm font-medium text-foreground">{displayName}</span>
            <Badge variant="outline" size="sm">
              {`v${plugin.manifest.version}`}
            </Badge>
            <Badge variant="secondary" size="sm">
              <PluginStateLabel state={plugin.state} />
            </Badge>
            {plugin.tools.length > 0 ? (
              <Badge variant="outline" size="sm">
                {gt("{count, plural, one {{count} tool} other {{count} tools}}", {
                  count: plugin.tools.length,
                })}
              </Badge>
            ) : null}
          </div>
          {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <code className="font-mono">{plugin.id}</code>
            {plugin.runtimeVersion ? <span>{plugin.runtimeVersion}</span> : null}
            {summaryText ? <span>{summaryText}</span> : null}
          </div>
          {plugin.lastError ? <p className="text-xs text-destructive">{plugin.lastError}</p> : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Switch
            checked={plugin.enabled}
            disabled={!canWriteAccess || busyAction !== null}
            onCheckedChange={(checked) => handleToggleEnabled(Boolean(checked))}
            aria-label={gt("Enable {name}", { name: displayName })}
          />
          <Button
            size="xs"
            variant="outline"
            disabled={!canWriteAccess || busyAction !== null}
            onClick={handleReload}
            aria-label={gt("Reload {name}", { name: displayName })}
          >
            {busyAction === "reload" ? <Spinner size="sm" /> : <RotateCwIcon className="size-3" />}
            <span>{gt("Reload")}</span>
          </Button>
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={!canWriteAccess || busyAction !== null}
            onClick={() => onRequestUninstall(plugin)}
            aria-label={gt("Uninstall {name}", { name: displayName })}
          >
            <Trash2Icon className="size-3" />
          </Button>
        </div>
      </div>

      {!plugin.manifest.localOnly ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/50 bg-muted/15 px-3 py-2">
          <div className="space-y-0.5">
            <p className="text-xs font-medium text-foreground">
              <T>Share over EasyTier mesh</T>
            </p>
            <p className="text-xs text-muted-foreground">
              <T>Allow your other EasyTier machines to use this plugin remotely.</T>
            </p>
          </div>
          <Switch
            checked={plugin.meshShare}
            disabled={!canWriteAccess || busyAction !== null}
            onCheckedChange={(checked) => handleToggleMeshShare(Boolean(checked))}
            aria-label={gt("Share {name} over EasyTier mesh", { name: displayName })}
          />
        </div>
      ) : null}

      {schemaFields.length > 0 ? (
        <div className="space-y-3 rounded-lg border border-border/50 p-3">
          {schemaFields.map((field) => {
            const labelText = resolveLocalizedText(field.label, locale) || field.key;
            const fieldDesc = resolveLocalizedText(field.description, locale);
            const placeholderText = resolveLocalizedText(field.placeholder, locale);
            const value = configDraft[field.key];

            if (field.type === "boolean") {
              return (
                <div key={field.key} className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5">
                    <span className="text-xs font-medium text-foreground">{labelText}</span>
                    {fieldDesc ? (
                      <p className="text-xs text-muted-foreground">{fieldDesc}</p>
                    ) : null}
                  </div>
                  <Switch
                    checked={Boolean(value)}
                    disabled={!canWriteAccess || busyAction !== null}
                    onCheckedChange={(checked) =>
                      setConfigDraft((prev) => ({ ...prev, [field.key]: Boolean(checked) }))
                    }
                    aria-label={labelText}
                  />
                </div>
              );
            }

            if (field.type === "select" && field.options) {
              const selectedVal = typeof value === "string" ? value : "";
              return (
                <div key={field.key} className="space-y-1">
                  <label className="block text-xs font-medium text-foreground">{labelText}</label>
                  {fieldDesc ? <p className="text-xs text-muted-foreground">{fieldDesc}</p> : null}
                  <Select
                    value={selectedVal}
                    onValueChange={(next) => {
                      if (next !== null) {
                        setConfigDraft((prev) => ({ ...prev, [field.key]: next }));
                      }
                    }}
                    disabled={!canWriteAccess || busyAction !== null}
                  >
                    <SelectTrigger size="sm" className="w-full sm:max-w-sm" aria-label={labelText}>
                      <SelectValue>
                        {(current: string | null) => {
                          const found = field.options?.find((opt) => opt.value === current);
                          return found
                            ? resolveLocalizedText(found.label, locale)
                            : (current ?? "");
                        }}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="start">
                      {field.options.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {resolveLocalizedText(opt.label, locale)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              );
            }

            if (field.type === "string-array") {
              const lines = Array.isArray(value)
                ? value.map(String).join("\n")
                : typeof value === "string"
                  ? value
                  : "";
              return (
                <div key={field.key} className="space-y-1">
                  <label className="block text-xs font-medium text-foreground">{labelText}</label>
                  {fieldDesc ? <p className="text-xs text-muted-foreground">{fieldDesc}</p> : null}
                  <Textarea
                    value={lines}
                    disabled={!canWriteAccess || busyAction !== null}
                    placeholder={placeholderText || undefined}
                    onChange={(event) => {
                      const nextLines = event.target.value
                        .split("\n")
                        .map((item) => item.trim())
                        .filter(Boolean);
                      setConfigDraft((prev) => ({ ...prev, [field.key]: nextLines }));
                    }}
                  />
                </div>
              );
            }

            const strVal =
              typeof value === "number" || typeof value === "string" ? String(value) : "";
            const isSavedPassword =
              field.type === "password" && configuredPasswordSet.has(field.key) && strVal === "";

            return (
              <div key={field.key} className="space-y-1">
                <label className="block text-xs font-medium text-foreground">{labelText}</label>
                {fieldDesc ? <p className="text-xs text-muted-foreground">{fieldDesc}</p> : null}
                <Input
                  type={
                    field.type === "password"
                      ? "password"
                      : field.type === "number"
                        ? "number"
                        : "text"
                  }
                  value={strVal}
                  disabled={!canWriteAccess || busyAction !== null}
                  placeholder={
                    isSavedPassword
                      ? gt("Saved (leave blank to keep current value)")
                      : placeholderText || undefined
                  }
                  onChange={(event) => {
                    const nextRaw = event.target.value;
                    setConfigDraft((prev) => ({
                      ...prev,
                      [field.key]: field.type === "number" ? Number(nextRaw) : nextRaw,
                    }));
                  }}
                />
              </div>
            );
          })}

          {canWriteAccess ? (
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                size="sm"
                variant="outline"
                disabled={busyAction !== null}
                onClick={handleSaveConfig}
              >
                {busyAction === "saveConfig" ? <Spinner size="sm" /> : null}
                <span>{gt("Save configuration")}</span>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {actions.length > 0 || plugin.tools.length > 0 ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            {actions.map((action) => (
              <Button
                key={action.id}
                size="xs"
                variant={action.variant === "destructive" ? "destructive-outline" : "outline"}
                disabled={!canOperate || !plugin.enabled || busyAction !== null}
                onClick={() => handleRunAction(action)}
              >
                {busyAction === `action:${action.id}` ? <Spinner size="sm" /> : null}
                <span>{resolveLocalizedText(action.label, locale)}</span>
              </Button>
            ))}

            {plugin.tools.length > 0 ? (
              <Collapsible open={toolsOpen} onOpenChange={setToolsOpen}>
                <CollapsibleTrigger className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                  <ChevronDownIcon className="size-3.5" />
                  <span>
                    {toolsOpen
                      ? gt("Hide MCP tools")
                      : gt("Show MCP tools ({count})", { count: plugin.tools.length })}
                  </span>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="mt-2 max-h-56 space-y-1.5 overflow-y-auto rounded-lg border border-border/50 bg-muted/15 p-2.5">
                    {plugin.tools.map((tool) => (
                      <div key={tool.name} className="space-y-0.5 text-xs">
                        <div className="flex items-center gap-2">
                          <code className="font-mono font-medium text-foreground">{tool.name}</code>
                          {tool.annotations?.readOnlyHint ? (
                            <Badge variant="outline" size="sm">
                              {gt("Read-only")}
                            </Badge>
                          ) : null}
                        </div>
                        {tool.description ? (
                          <p className="text-muted-foreground">{tool.description}</p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            ) : null}
          </div>

          {actionOutput ? (
            <p className="rounded-md bg-muted/25 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
              {actionOutput}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function PluginsSettingsPanel() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const preparedOption = usePreparedConnection(environmentId);
  const prepared = preparedOption._tag === "Some" ? preparedOption.value : null;
  const httpBaseUrl = prepared?.httpBaseUrl ?? null;
  const bearerToken = extractBearerToken(prepared?.httpAuthorization ?? null);
  const canWriteAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { locale } = useSyncExternalStore(subscribeI18n, getI18nSnapshot);

  const [overview, setOverview] = useState<PluginsOverviewResponse | null>(null);
  const [loadedBaseUrl, setLoadedBaseUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const [installOpen, setInstallOpen] = useState(false);
  const [installSource, setInstallSource] = useState("");
  const [installSha256, setInstallSha256] = useState("");
  const [isInstalling, setIsInstalling] = useState(false);

  const [pluginPendingUninstall, setPluginPendingUninstall] =
    useState<PluginRuntimeSnapshot | null>(null);
  const [isUninstalling, setIsUninstalling] = useState(false);

  const isLoading = httpBaseUrl !== null && loadedBaseUrl !== httpBaseUrl;

  const reloadOverview = async () => {
    if (!httpBaseUrl) return;
    const next = await requestPluginsApi<PluginsOverviewResponse>({
      httpBaseUrl,
      bearerToken,
      path: "/api/plugins",
    });
    setOverview(next);
    setError(null);
    setLoadedBaseUrl(httpBaseUrl);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches installed plugins and EasyTier mesh federation state when the selected environment changes
  useEffect(() => {
    if (!httpBaseUrl) return;
    let cancelled = false;
    void requestPluginsApi<PluginsOverviewResponse>({
      httpBaseUrl,
      bearerToken,
      path: "/api/plugins",
    })
      .then((next) => {
        if (cancelled) return;
        setOverview(next);
        setError(null);
        setLoadedBaseUrl(httpBaseUrl);
      })
      .catch((cause) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : gt("Could not load plugins."));
        setLoadedBaseUrl(httpBaseUrl);
      });
    return () => {
      cancelled = true;
    };
  }, [bearerToken, gt, httpBaseUrl]);

  const handleRefreshNow = async () => {
    if (!httpBaseUrl || isRefreshing) return;
    setIsRefreshing(true);
    await (async () => {
      try {
        const next = await requestPluginsApi<PluginsOverviewResponse>({
          httpBaseUrl,
          bearerToken,
          method: canWriteAccess ? "POST" : "GET",
          path: canWriteAccess ? "/api/plugins/refresh" : "/api/plugins",
        });
        setOverview(next);
        setError(null);
        toastManager.add({
          type: "success",
          title: gt("Plugins refreshed"),
        });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : gt("Failed to refresh plugins.");
        setError(message);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Refresh failed"),
            description: message,
          }),
        );
      }
    })().finally(() => {
      setIsRefreshing(false);
    });
  };

  const handleToggleMeshFederation = async (checked: boolean) => {
    if (!httpBaseUrl || !canWriteAccess) return;
    try {
      await requestPluginsApi({
        httpBaseUrl,
        bearerToken,
        method: "PUT",
        path: "/api/plugins/host-config",
        body: { meshFederationEnabled: checked },
      });
      await reloadOverview();
    } catch (cause) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not update federation setting"),
          description: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    }
  };

  const handleToggleFederatedPlugin = async (entry: FederatedPluginSnapshot, checked: boolean) => {
    if (!httpBaseUrl || !canWriteAccess || !overview) return;
    try {
      await requestPluginsApi({
        httpBaseUrl,
        bearerToken,
        method: "PUT",
        path: "/api/plugins/host-config",
        body: {
          disabledFederatedPlugins: {
            ...overview.hostConfig.disabledFederatedPlugins,
            [entry.key]: !checked,
          },
        },
      });
      await reloadOverview();
    } catch (cause) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not update federated plugin"),
          description: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    }
  };

  const handleInstall = async () => {
    if (!httpBaseUrl || !canWriteAccess || isInstalling || !installSource.trim()) return;
    setIsInstalling(true);
    await (async () => {
      try {
        await requestPluginsApi({
          httpBaseUrl,
          bearerToken,
          method: "POST",
          path: "/api/plugins/install",
          body: {
            source: installSource.trim(),
            ...(installSha256.trim() ? { sha256: installSha256.trim() } : {}),
          },
        });
        setInstallSource("");
        setInstallSha256("");
        setInstallOpen(false);
        await reloadOverview();
        toastManager.add({
          type: "success",
          title: gt("Plugin installed"),
        });
      } catch (cause) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Plugin installation failed"),
            description: cause instanceof Error ? cause.message : String(cause),
          }),
        );
      }
    })().finally(() => {
      setIsInstalling(false);
    });
  };

  const handleConfirmUninstall = async () => {
    if (!httpBaseUrl || !pluginPendingUninstall || isUninstalling) return;
    setIsUninstalling(true);
    await (async () => {
      try {
        await requestPluginsApi({
          httpBaseUrl,
          bearerToken,
          method: "DELETE",
          path: `/api/plugins/${encodeURIComponent(pluginPendingUninstall.id)}`,
        });
        setPluginPendingUninstall(null);
        await reloadOverview();
        toastManager.add({
          type: "success",
          title: gt("Plugin uninstalled"),
        });
      } catch (cause) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Uninstall failed"),
            description: cause instanceof Error ? cause.message : String(cause),
          }),
        );
      }
    })().finally(() => {
      setIsUninstalling(false);
    });
  };

  return (
    <SettingsPageContainer>
      <LocalUiExtensionsSection />
      {error ? (
        <Alert variant="error">
          <AlertTitle>{gt("Could not load plugin host")}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <SettingsSection
        {...searchableSetting("plugins")}
        title={gt("Runtime Plugins")}
        headerAction={
          <div className="flex items-center gap-2">
            {canWriteAccess ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!httpBaseUrl}
                onClick={() => setInstallOpen((prev) => !prev)}
              >
                <span>{gt("Install or update")}</span>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={!httpBaseUrl || isRefreshing || isLoading}
              onClick={() => void handleRefreshNow()}
            >
              {isRefreshing ? <Spinner size="sm" /> : <RefreshCwIcon className="size-3" />}
              <span>{isRefreshing ? gt("Refreshing…") : gt("Refresh")}</span>
            </Button>
          </div>
        }
      >
        <SettingsRow
          title={gt("Plugins folder & EasyTier federation")}
          description={
            overview
              ? gt(
                  "Plugins in {dir} hot-reload independently of major releases. EasyTier federation mirrors shared peer plugins automatically.",
                  { dir: overview.pluginsDir },
                )
              : gt("Connect to an environment to manage local and EasyTier federated plugins.")
          }
          control={
            overview ? (
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">
                  <T>EasyTier federation</T>
                </span>
                <Switch
                  checked={overview.hostConfig.meshFederationEnabled}
                  disabled={!canWriteAccess}
                  onCheckedChange={(checked) => void handleToggleMeshFederation(Boolean(checked))}
                  aria-label={gt("EasyTier plugin federation")}
                />
              </div>
            ) : null
          }
        />

        {installOpen && canWriteAccess ? (
          <div className="space-y-3 border-t border-border/50 bg-muted/15 px-3 py-3 sm:px-4">
            <div className="space-y-1">
              <label className="block text-xs font-medium text-foreground">
                <T>Plugin source path or HTTPS package URL</T>
              </label>
              <Input
                value={installSource}
                disabled={isInstalling}
                placeholder={gt("/path/to/plugin-folder or https://example.com/plugin.tar.gz")}
                onChange={(event) => setInstallSource(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <label className="block text-xs font-medium text-foreground">
                <T>SHA-256 checksum (optional, recommended for remote URLs)</T>
              </label>
              <Input
                value={installSha256}
                disabled={isInstalling}
                placeholder={gt("Optional 64-character hex digest")}
                onChange={(event) => setInstallSha256(event.target.value)}
              />
            </div>
            <div className="flex items-center justify-end gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={isInstalling}
                onClick={() => setInstallOpen(false)}
              >
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                disabled={isInstalling || !installSource.trim()}
                onClick={() => void handleInstall()}
              >
                {isInstalling ? <Spinner size="sm" /> : null}
                <span>{gt("Install plugin")}</span>
              </Button>
            </div>
          </div>
        ) : null}

        {isLoading && overview === null ? (
          <div className="flex items-center gap-2 border-t border-border/50 px-3 py-4 text-xs text-muted-foreground sm:px-4">
            <Spinner size="sm" />
            <span>{gt("Loading plugins…")}</span>
          </div>
        ) : overview && overview.localPlugins.length === 0 ? (
          <div className="border-t border-border/50 px-3 py-4 text-xs text-muted-foreground sm:px-4">
            <T>
              No plugins installed in this environment yet. Install a plugin directory or package to
              extend agents without rebuilding Quixotic.
            </T>
          </div>
        ) : httpBaseUrl && overview ? (
          overview.localPlugins.map((plugin) => (
            <LocalPluginCard
              key={`${plugin.id}:${JSON.stringify(plugin.config)}:${plugin.tools.length}:${plugin.state}`}
              plugin={plugin}
              locale={locale}
              httpBaseUrl={httpBaseUrl}
              bearerToken={bearerToken}
              canWriteAccess={canWriteAccess}
              canOperate={canOperate}
              onOverviewRefresh={reloadOverview}
              onRequestUninstall={(target) => setPluginPendingUninstall(target)}
            />
          ))
        ) : null}
      </SettingsSection>

      {overview && overview.federatedPlugins.length > 0 ? (
        <SettingsSection id="plugins-mesh" title={gt("EasyTier Mesh Shared Plugins")}>
          {overview.federatedPlugins.map((entry) => {
            const title = resolveLocalizedText(entry.displayName, locale) || entry.pluginId;
            const desc = resolveLocalizedText(entry.description, locale);
            return (
              <SettingsRow
                key={entry.key}
                title={title}
                description={desc || gt("Shared remotely by {peer}.", { peer: entry.peerLabel })}
                status={
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" size="sm">
                      {`${entry.peerLabel} (${entry.peerIp})`}
                    </Badge>
                    <Badge variant="outline" size="sm">
                      {`v${entry.version}`}
                    </Badge>
                    <Badge variant="secondary" size="sm">
                      {gt("{count, plural, one {{count} tool} other {{count} tools}}", {
                        count: entry.tools.length,
                      })}
                    </Badge>
                    {entry.shadowedByLocal ? (
                      <Badge variant="outline" size="sm">
                        {gt("Overridden by local plugin")}
                      </Badge>
                    ) : null}
                  </div>
                }
                control={
                  <Switch
                    checked={
                      overview.hostConfig.disabledFederatedPlugins[entry.key] !== true &&
                      !entry.shadowedByLocal
                    }
                    disabled={!canWriteAccess || entry.shadowedByLocal}
                    onCheckedChange={(checked) =>
                      void handleToggleFederatedPlugin(entry, Boolean(checked))
                    }
                    aria-label={gt("Use remote plugin {name}", { name: title })}
                  />
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}

      <AlertDialog
        open={pluginPendingUninstall !== null}
        onOpenChange={(open) => {
          if (!open && !isUninstalling) setPluginPendingUninstall(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Uninstall “
                <Var>
                  {pluginPendingUninstall
                    ? resolveLocalizedText(pluginPendingUninstall.manifest.displayName, locale) ||
                      pluginPendingUninstall.id
                    : ""}
                </Var>
                ”?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                The plugin runtime will stop and its folder will be removed. Your local config
                backup is kept outside the active plugin directory.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={isUninstalling}
              render={<Button variant="outline" disabled={isUninstalling} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={isUninstalling}
              onClick={() => void handleConfirmUninstall()}
            >
              {isUninstalling ? gt("Uninstalling…") : gt("Uninstall")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsPageContainer>
  );
}
