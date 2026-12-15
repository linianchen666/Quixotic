import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  WEB_MCP_CONNECTOR_BASE_URL_MAX_LENGTH,
  type EnvironmentId,
  type ProjectId,
  type WebMcpConnectorAccessLevel,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { CheckIcon, CopyIcon, EyeIcon, EyeOffIcon, RefreshCwIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import {
  mutateWebMcpConnector,
  useWebMcpConnector,
  webMcpConnectorFailureMessage,
} from "../../lib/webMcpConnectorApi";
import { useProjects } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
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
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function maskConnectorUrl(url: string): string {
  const marker = "/mcp/k/";
  const idx = url.indexOf(marker);
  if (idx === -1) return url;
  const prefix = url.slice(0, idx + marker.length);
  const token = url.slice(idx + marker.length);
  if (token.length <= 8) return `${prefix}••••••••`;
  return `${prefix}${token.slice(0, 4)}••••••••${token.slice(-4)}`;
}

export function WebMcpConnectorSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  if (environmentId === null || !canWriteSettings || !canOperate) {
    return (
      <SettingsSection {...setting("web-mcp-connector")}>
        <SettingsRow
          title={
            environmentId === null
              ? gt("Connect an environment to configure its Web MCP connector.")
              : gt(
                  "Settings write and operate access are required to manage the Web MCP connector.",
                )
          }
        />
      </SettingsSection>
    );
  }

  return <HostWebMcpConnector key={environmentId} environmentId={environmentId} />;
}

function HostWebMcpConnector({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const state = useWebMcpConnector(environmentId);
  const mutate = useAtomCommand(mutateWebMcpConnector, {
    reportFailure: false,
    reportDefect: false,
  });
  const allProjects = useProjects();
  const envProjects = allProjects.filter(
    (project) => project.environmentId === environmentId && project.isScratch !== true,
  );

  const [baseUrlDraft, setBaseUrlDraft] = useState<string | null>(null);
  const [revealUrl, setRevealUrl] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"connector" | "oauth" | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  const accessLevelLabels: Record<WebMcpConnectorAccessLevel, string> = {
    l1_orchestrate: gt("L1 · Orchestration only"),
    l2_read: gt("L2 · Read-only workspace + orchestration"),
    l3_write_exec: gt("L3 · Read/write workspace + commands"),
  };

  const apply = async (action: Parameters<typeof mutate>[0]) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const result = await mutate(action).finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
    if (result._tag === "Success") {
      if (action.type === "update" && action.payload.publicBaseUrl !== undefined) {
        setBaseUrlDraft(null);
      }
      if (action.type === "rotateToken") {
        toastManager.add({
          type: "success",
          title: gt("Connector secret key rotated. Previous URL is now invalid."),
        });
      }
    } else {
      const failure = squashAtomCommandFailure(result);
      setError(
        webMcpConnectorFailureMessage(failure) ??
          gt("Could not update Web MCP connector settings on this host."),
      );
    }
  };

  const copyText = async (kind: "connector" | "oauth", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(kind);
      setTimeout(() => setCopiedKey((current) => (current === kind ? null : current)), 1800);
    } catch {
      toastManager.add({ type: "error", title: gt("Could not copy to clipboard.") });
    }
  };

  const data = state.data;
  const config = data?.config;
  const currentBaseUrl = baseUrlDraft ?? config?.publicBaseUrl ?? "";
  const baseUrlDirty =
    config !== undefined && baseUrlDraft !== null && baseUrlDraft.trim() !== config.publicBaseUrl;
  const allowedSet = new Set(config?.allowedProjectIds ?? []);

  const toggleProject = (projectId: ProjectId) => {
    if (!config) return;
    const next = new Set(config.allowedProjectIds);
    if (next.has(projectId)) next.delete(projectId);
    else next.add(projectId);
    void apply({
      type: "update",
      environmentId,
      payload: { allowedProjectIds: [...next] },
    });
  };

  return (
    <SettingsSection {...setting("web-mcp-connector")}>
      {data === null && state.isPending ? (
        <SettingsRow title={gt("Loading Web MCP connector…")} control={<Spinner />} />
      ) : null}

      {state.error !== null ? (
        <SettingsRow
          title={
            webMcpConnectorFailureMessage(state.failure) ??
            gt("Could not load Web MCP connector settings on this host.")
          }
          control={
            <Button size="xs" variant="outline" onClick={state.refresh}>
              {gt("Retry")}
            </Button>
          }
        />
      ) : null}

      {config ? (
        <>
          <SettingsRow
            title={gt("Enable Web MCP connector")}
            description={gt(
              "Allow web AI clients (such as Gemini or ChatGPT) to connect over HTTPS via a revocable secret-key MCP endpoint.",
            )}
            control={
              <Switch
                checked={config.enabled}
                disabled={busy}
                onCheckedChange={(checked) =>
                  void apply({
                    type: "update",
                    environmentId,
                    payload: { enabled: checked },
                  })
                }
              />
            }
          />

          <SettingsRow
            title={gt("Access level")}
            description={gt(
              "L1 allows project/thread orchestration only. L2 adds sandboxed read/search/git tools. L3 adds file editing and guarded shell commands.",
            )}
            control={
              <Select
                value={config.accessLevel}
                disabled={busy}
                onValueChange={(value) => {
                  if (
                    value === "l1_orchestrate" ||
                    value === "l2_read" ||
                    value === "l3_write_exec"
                  ) {
                    void apply({
                      type: "update",
                      environmentId,
                      payload: { accessLevel: value },
                    });
                  }
                }}
              >
                <SelectTrigger size="sm" className="w-full sm:w-64">
                  <SelectValue>{accessLevelLabels[config.accessLevel]}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {(["l1_orchestrate", "l2_read", "l3_write_exec"] as const).map((level) => (
                    <SelectItem hideIndicator key={level} value={level}>
                      {accessLevelLabels[level]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />

          <SettingsRow
            title={gt("Public HTTPS base URL")}
            description={gt(
              "Your reverse-proxy domain pointing to this host (for example https://mcp-host.example.com).",
            )}
            control={
              <div className="flex w-full items-center gap-2 sm:w-80">
                <Input
                  size="sm"
                  type="url"
                  placeholder="https://mcp-host.example.com"
                  maxLength={WEB_MCP_CONNECTOR_BASE_URL_MAX_LENGTH}
                  value={currentBaseUrl}
                  disabled={busy}
                  onChange={(event) => setBaseUrlDraft(event.currentTarget.value)}
                />
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || !baseUrlDirty}
                  onClick={() =>
                    void apply({
                      type: "update",
                      environmentId,
                      payload: { publicBaseUrl: currentBaseUrl },
                    })
                  }
                >
                  {gt("Save")}
                </Button>
              </div>
            }
          />

          {data?.connectorUrl ? (
            <SettingsRow
              title={gt("Connector URL (Secret Key)")}
              description={
                <span className="flex flex-col gap-1">
                  <span>
                    {gt(
                      "Paste into Gemini or ChatGPT custom MCP settings (No Auth). Keep this URL private.",
                    )}
                  </span>
                  <code className="rounded bg-muted px-2 py-1 font-mono text-xs break-all text-foreground">
                    {revealUrl ? data.connectorUrl : maskConnectorUrl(data.connectorUrl)}
                  </code>
                </span>
              }
              control={
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={revealUrl ? gt("Hide URL") : gt("Reveal URL")}
                    onClick={() => setRevealUrl((current) => !current)}
                  >
                    {revealUrl ? (
                      <EyeOffIcon className="size-3.5" aria-hidden />
                    ) : (
                      <EyeIcon className="size-3.5" aria-hidden />
                    )}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void copyText("connector", data.connectorUrl!)}
                  >
                    {copiedKey === "connector" ? (
                      <CheckIcon className="size-3.5" aria-hidden />
                    ) : (
                      <CopyIcon className="size-3.5" aria-hidden />
                    )}
                    {copiedKey === "connector" ? gt("Copied") : gt("Copy")}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setConfirmRotate(true)}
                  >
                    <RefreshCwIcon className="size-3.5" aria-hidden />
                    {gt("Rotate key")}
                  </Button>
                </div>
              }
            />
          ) : null}

          {data?.oauthMcpUrl ? (
            <SettingsRow
              title={gt("OAuth MCP URL")}
              description={
                <code className="rounded bg-muted px-2 py-1 font-mono text-xs break-all text-foreground">
                  {data.oauthMcpUrl}
                </code>
              }
              control={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void copyText("oauth", data.oauthMcpUrl!)}
                >
                  {copiedKey === "oauth" ? (
                    <CheckIcon className="size-3.5" aria-hidden />
                  ) : (
                    <CopyIcon className="size-3.5" aria-hidden />
                  )}
                  {copiedKey === "oauth" ? gt("Copied") : gt("Copy")}
                </Button>
              }
            />
          ) : null}

          <div className="space-y-2 border-t border-border/50 px-4 py-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-medium">{gt("Authorized projects (L2 / L3)")}</div>
              <span className="text-xs text-muted-foreground">
                {gt("{count} selected", { count: config.allowedProjectIds.length })}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {gt(
                "Only checked projects are accessible to workspace file and command tools. Sensitive files (.env, keys, .ssh, .t3) are always blocked.",
              )}
            </p>
            {envProjects.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {gt("No projects registered on this host.")}
              </p>
            ) : (
              <div className="grid max-h-48 gap-1.5 overflow-y-auto pt-1">
                {envProjects.map((project) => (
                  <label
                    key={project.id}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-border/50 px-2.5 py-1.5 text-xs hover:bg-muted/40"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={allowedSet.has(project.id)}
                        disabled={busy}
                        onChange={() => toggleProject(project.id)}
                      />
                      <span className="truncate font-medium text-foreground">{project.title}</span>
                    </span>
                    <span className="max-w-60 truncate font-mono text-2xs text-muted-foreground">
                      {project.workspaceRoot}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-border/50 px-4 py-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-medium">{gt("Recent Web MCP audit log")}</div>
              {data && data.audit.length > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void apply({ type: "clearAudit", environmentId })}
                >
                  {gt("Clear")}
                </Button>
              ) : null}
            </div>
            {data && data.audit.length > 0 ? (
              <div className="grid max-h-48 gap-1 overflow-y-auto text-xs">
                {data.audit.slice(0, 25).map((entry) => (
                  <div
                    key={entry.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/40 px-2 py-1"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Badge
                        variant={
                          entry.outcome === "ok"
                            ? "secondary"
                            : entry.outcome === "denied"
                              ? "outline"
                              : "destructive"
                        }
                      >
                        {entry.outcome}
                      </Badge>
                      <code className="font-mono text-2xs">{entry.tool}</code>
                      <span className="truncate text-muted-foreground">{entry.summary}</span>
                    </span>
                    <span className="shrink-0 text-2xs text-muted-foreground">
                      {gt("{duration} ms · {time}", {
                        duration: entry.durationMs,
                        time: formatDateTimeTimestamp(entry.timestamp, timestampFormat),
                      })}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {gt("No Web MCP calls recorded yet.")}
              </p>
            )}
          </div>
        </>
      ) : null}

      {error !== null ? (
        <p role="alert" className="px-4 py-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <AlertDialog open={confirmRotate} onOpenChange={setConfirmRotate}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt("Rotate Web MCP secret key?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt(
                "This immediately invalidates the current connector URL. Update Gemini or ChatGPT with the new URL to reconnect.",
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {gt("Cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                setConfirmRotate(false);
                void apply({ type: "rotateToken", environmentId });
              }}
            >
              {gt("Rotate key")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}
