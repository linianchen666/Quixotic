import {
  AuthSettingsWriteScope,
  resolveProviderInstanceEnabled,
  type EnvironmentId,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettingsPatch,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { MoreVerticalIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  isProviderInstancePickerReady,
  normalizeProviderAccentColor,
  providerInstanceEntriesFor,
} from "../../providerInstances";
import { useManagedPolicy } from "../../state/managedPolicy";
import { readEnvironmentScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { ManagedControl } from "../ManagedPolicy";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";
import { AddManagedCodexAccountDialog } from "./CodexSetupSection";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";
import {
  ANTIGRAVITY_DRIVER_KIND,
  CODEX_DRIVER_KIND,
  isExplicitDefaultAccount,
  resolveAccountBilling,
  resolveAccountCapabilities,
  resolveAccountDefaultModelSlug,
  resolveAccountDisplayName,
  resolveAccountStatus,
  selectAccountUsageWindows,
} from "./ProviderAccountsSection.logic";
import { providerClients } from "./providerDriverMeta";
import { PROVIDER_STATUS_STYLES } from "./providerStatus";
import { useSearchableSetting } from "./settingsSearch";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";

export interface UnifiedAccountRow {
  readonly instanceId: ProviderInstanceId;
  readonly explicitInstance: ProviderInstanceConfig | undefined;
  readonly driver: ProviderDriverKind;
  readonly isDefault: boolean;
  readonly isDirty: boolean;
}

type AddAccountFlow =
  | { readonly kind: "codex-chatgpt" }
  | {
      readonly kind: "provider-wizard";
      readonly driver: ProviderDriverKind;
      readonly config?: Record<string, unknown> | undefined;
      readonly label?: string | undefined;
    };

interface RenameAccountTarget {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driverLabel: string;
}

interface ProviderAccountsSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
  readonly settings: UnifiedSettings;
  readonly serverProviders: ReadonlyArray<ServerProvider>;
  readonly rows: ReadonlyArray<UnifiedAccountRow>;
  readonly selectedInstanceId: ProviderInstanceId | null;
  readonly onSelectInstance: (instanceId: ProviderInstanceId) => void;
  readonly onFocusInstanceAuth: (instanceId: ProviderInstanceId) => void;
  readonly onFocusInstanceDetail: (instanceId: ProviderInstanceId) => void;
  readonly onUpdateInstance: (
    instanceId: ProviderInstanceId,
    previous: ProviderInstanceConfig,
    next: ProviderInstanceConfig,
  ) => Promise<boolean>;
  readonly onDeleteInstance: (
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  ) => Promise<void>;
  readonly onResetDefaultInstance: (driverKind: ProviderDriverKind) => Promise<void>;
  readonly onUpdateSettings: (patch: ServerSettingsPatch) => void;
}

function RenameAccountDialog({
  target,
  readOnly,
  onClose,
  onSave,
}: {
  readonly target: RenameAccountTarget;
  readonly readOnly: boolean;
  readonly onClose: () => void;
  readonly onSave: (
    instanceId: ProviderInstanceId,
    previous: ProviderInstanceConfig,
    next: ProviderInstanceConfig,
  ) => Promise<boolean>;
}) {
  const gt = useGT();
  const [name, setName] = useState(target.instance.displayName ?? "");
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    if (saving || readOnly) return;
    setSaving(true);
    const trimmed = name.trim();
    const { displayName: _omit, ...rest } = target.instance;
    const nextInstance =
      trimmed.length > 0
        ? ({ ...rest, displayName: trimmed } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig);
    const saved = await onSave(target.instanceId, target.instance, nextInstance);
    setSaving(false);
    if (saved) onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Rename account</T>
          </DialogTitle>
          <DialogDescription>
            <T>Shown in the account list, provider settings, and model picker.</T>
          </DialogDescription>
        </DialogHeader>
        <form
          id="rename-provider-account"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogPanel>
            <Input
              aria-label={gt("Account alias")}
              size="sm"
              value={name}
              disabled={saving || readOnly}
              placeholder={target.driverLabel}
              spellCheck={false}
              onChange={(event) => setName(event.target.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" size="sm" disabled={saving || readOnly}>
              {saving ? gt("Saving…") : gt("Save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function ProviderAccountsSection({
  environmentId,
  environmentLabel,
  readOnly,
  canWriteSettings,
  settings,
  serverProviders,
  rows,
  selectedInstanceId,
  onSelectInstance,
  onFocusInstanceAuth,
  onFocusInstanceDetail,
  onUpdateInstance,
  onDeleteInstance,
  onResetDefaultInstance,
  onUpdateSettings,
}: ProviderAccountsSectionProps) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const managedPolicy = useManagedPolicy(environmentId);
  const capabilities = resolveAccountCapabilities({ readOnly, managedPolicy }, m);
  const [addFlow, setAddFlow] = useState<AddAccountFlow | null>(null);
  const [renamingTarget, setRenamingTarget] = useState<RenameAccountTarget | null>(null);

  const entries = providerInstanceEntriesFor(serverProviders, settings, null);
  const defaultPresentation = resolveDefaultModelSettingsPresentation(
    {
      entries,
      providers: serverProviders,
      settings,
      projectId: null,
    },
    m,
  );
  const defaultSelection = defaultPresentation.selection;
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    serverProviders,
    defaultSelection?.instanceId,
    defaultSelection?.model,
  );
  const activeDefaultEntry = entries.find(
    (entry) => entry.instanceId === defaultSelection?.instanceId,
  );
  const canEditDefaultModel = canWriteSettings && !capabilities.defaultModelLocked;

  const setDefaultModel = (value: ModelSelection | null) => {
    if (!canEditDefaultModel || !readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
      return;
    }
    onUpdateSettings({ defaultModelSelection: value });
  };

  const setAccountAsDefault = (instanceId: ProviderInstanceId) => {
    const model = resolveAccountDefaultModelSlug({
      instanceId,
      serverProviders,
      settings,
    });
    if (!model) return;
    setDefaultModel(pickModelSelection(defaultSelection, instanceId, model));
  };

  const codexAddControl = capabilities.canAddCodex ? (
    capabilities.codexSetupModeLocked ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        onClick={() =>
          setAddFlow({
            kind: "provider-wizard",
            driver: CODEX_DRIVER_KIND,
          })
        }
      >
        <PlusIcon className="size-3" aria-hidden />
        <T>Add Codex</T>
      </Button>
    ) : (
      <Menu>
        <MenuTrigger
          render={
            <Button type="button" size="xs" variant="outline">
              <PlusIcon className="size-3" aria-hidden />
              <T>Add Codex</T>
            </Button>
          }
        />
        <MenuPopup align="end">
          <MenuItem onClick={() => setAddFlow({ kind: "codex-chatgpt" })}>
            <T>ChatGPT subscription</T>
          </MenuItem>
          <MenuItem
            onClick={() =>
              setAddFlow({
                kind: "provider-wizard",
                driver: CODEX_DRIVER_KIND,
              })
            }
          >
            <T>Codex CLI or API</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    )
  ) : !readOnly && capabilities.codexDisallowedReason ? (
    <ManagedControl reason={capabilities.codexDisallowedReason}>
      <Button type="button" size="xs" variant="outline" disabled>
        <PlusIcon className="size-3" aria-hidden />
        <T>Add Codex</T>
      </Button>
    </ManagedControl>
  ) : null;

  const antigravityAddControl = capabilities.canAddAntigravity ? (
    capabilities.antigravityAuthMethodLocked ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        onClick={() =>
          setAddFlow({
            kind: "provider-wizard",
            driver: ANTIGRAVITY_DRIVER_KIND,
          })
        }
      >
        <PlusIcon className="size-3" aria-hidden />
        <T>Add Antigravity</T>
      </Button>
    ) : (
      <Menu>
        <MenuTrigger
          render={
            <Button type="button" size="xs" variant="outline">
              <PlusIcon className="size-3" aria-hidden />
              <T>Add Antigravity</T>
            </Button>
          }
        />
        <MenuPopup align="end">
          <MenuItem
            onClick={() =>
              setAddFlow({
                kind: "provider-wizard",
                driver: ANTIGRAVITY_DRIVER_KIND,
                config: { authMethod: "oauth-personal" },
                label: "Antigravity",
              })
            }
          >
            <T>Google account (subscription)</T>
          </MenuItem>
          <MenuItem
            onClick={() =>
              setAddFlow({
                kind: "provider-wizard",
                driver: ANTIGRAVITY_DRIVER_KIND,
                config: { authMethod: "oauth-business" },
                // oxlint-disable-next-line t3code/no-untranslated-copy -- Google product name
                label: "Gemini Enterprise",
              })
            }
          >
            <T>Gemini Enterprise (subscription)</T>
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            onClick={() =>
              setAddFlow({
                kind: "provider-wizard",
                driver: ANTIGRAVITY_DRIVER_KIND,
                config: { authMethod: "agent-platform" },
                // oxlint-disable-next-line t3code/no-untranslated-copy -- Google Cloud product name
                label: "Vertex AI",
              })
            }
          >
            <T>Vertex AI (Agent Platform)</T>
          </MenuItem>
          <MenuItem
            onClick={() =>
              setAddFlow({
                kind: "provider-wizard",
                driver: ANTIGRAVITY_DRIVER_KIND,
                config: { authMethod: "gemini-api-key" },
                // oxlint-disable-next-line t3code/no-untranslated-copy -- Google product name
                label: "Gemini API",
              })
            }
          >
            <T>Gemini API key</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    )
  ) : !readOnly && capabilities.antigravityDisallowedReason ? (
    <ManagedControl reason={capabilities.antigravityDisallowedReason}>
      <Button type="button" size="xs" variant="outline" disabled>
        <PlusIcon className="size-3" aria-hidden />
        <T>Add Antigravity</T>
      </Button>
    </ManagedControl>
  ) : null;

  const headerAction =
    codexAddControl || antigravityAddControl ? (
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {codexAddControl}
        {antigravityAddControl}
      </div>
    ) : null;

  return (
    <>
      <SettingsSection {...searchableSetting("provider-accounts")} headerAction={headerAction}>
        {rows.length === 0 ? (
          <SettingsRow
            title={gt("No Codex or Antigravity accounts")}
            description={gt("Add a Codex or Antigravity account on {environment} to get started.", {
              environment: environmentLabel,
            })}
          />
        ) : (
          rows.map((row) => {
            const instance = row.explicitInstance ?? { driver: row.driver };
            const driverLabel = providerClients.get(row.driver)?.label ?? String(row.driver);
            const displayName = resolveAccountDisplayName(instance, driverLabel);
            const showDriverHint = displayName.toLowerCase() !== driverLabel.toLowerCase();
            const liveProvider = serverProviders.find(
              (candidate) => candidate.instanceId === row.instanceId,
            );
            const enabled = resolveProviderInstanceEnabled(instance);
            const accentColor = normalizeProviderAccentColor(instance.accentColor);
            const billing = resolveAccountBilling(
              { driver: row.driver, config: instance.config, liveProvider },
              m,
            );
            const status = resolveAccountStatus(
              { driver: row.driver, config: instance.config, enabled, liveProvider },
              m,
            );
            const usageWindows = enabled ? selectAccountUsageWindows(liveProvider, now) : [];
            const isActiveDefault = defaultSelection?.instanceId === row.instanceId;
            const isExplicitDefault = isExplicitDefaultAccount(
              settings.defaultModelSelection,
              row.instanceId,
            );
            const entry = entries.find((candidate) => candidate.instanceId === row.instanceId);
            const canSetAsDefault =
              canEditDefaultModel &&
              !isExplicitDefault &&
              entry !== undefined &&
              isProviderInstancePickerReady(entry) &&
              entry.snapshot.auth.status !== "unauthenticated" &&
              resolveAccountDefaultModelSlug({
                instanceId: row.instanceId,
                serverProviders,
                settings,
              }) !== null;
            const canRemove = !readOnly && !row.isDefault;
            const canReset = !readOnly && row.isDefault && row.isDirty;
            const hasMenuActions = !readOnly || canSetAsDefault;
            const selected = selectedInstanceId === row.instanceId;

            return (
              <div
                key={row.instanceId}
                data-slot="provider-account-row"
                className={cn(
                  "group/account relative flex flex-col gap-2 px-3 py-2.5 transition-colors sm:px-4 @min-[36rem]/providers:flex-row @min-[36rem]/providers:items-center @min-[36rem]/providers:justify-between @min-[36rem]/providers:gap-3",
                  selected ? "bg-foreground/[0.04]" : "hover:bg-muted/20",
                )}
              >
                <button
                  type="button"
                  className="absolute inset-0 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  aria-label={gt("Open {account} account settings", { account: displayName })}
                  aria-pressed={selected}
                  onClick={() => onFocusInstanceDetail(row.instanceId)}
                />
                <div
                  className={cn(
                    "pointer-events-none relative min-w-0 flex-1 space-y-1",
                    !enabled && !selected && "opacity-65",
                  )}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <ProviderInstanceIcon
                      driverKind={row.driver}
                      displayName={displayName}
                      accentColor={accentColor}
                      showBadge={Boolean(accentColor)}
                      className="size-4 shrink-0"
                      iconClassName="size-3.5 text-foreground/80"
                      badgeClassName="right-[-0.125rem] bottom-[-0.125rem] h-2.5 min-w-2.5 px-0.5 text-5xs"
                    />
                    <span className="max-w-full truncate text-sm font-medium text-foreground">
                      {displayName}
                    </span>
                    {showDriverHint ? (
                      <span className="shrink-0 text-xs text-muted-foreground">{driverLabel}</span>
                    ) : null}
                    {isActiveDefault ? (
                      <Badge variant="secondary" size="sm">
                        {isExplicitDefault
                          ? gt("Default", { $context: "default account badge" })
                          : gt("Auto default", {
                              $context: "automatically chosen default account",
                            })}
                      </Badge>
                    ) : null}
                    {billing ? (
                      <Badge
                        variant={billing.kind === "subscription" ? "info" : "outline"}
                        size="sm"
                      >
                        {billing.label}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 ps-6 text-xs text-muted-foreground">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <span
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          PROVIDER_STATUS_STYLES[status.statusKey].dot,
                        )}
                        aria-hidden
                      />
                      <span className="truncate">{status.label}</span>
                    </span>
                    {usageWindows.map((window) => {
                      const remaining = remainingPercent(window);
                      const resetsIn = formatResetsIn(window, now, m);
                      return (
                        <span
                          key={window.id}
                          className="inline-flex max-w-full items-center gap-1 rounded bg-muted/50 px-1.5 py-0.5 text-2xs tabular-nums"
                        >
                          <span className="truncate text-muted-foreground">{window.label}</span>
                          <span
                            className={cn(
                              "shrink-0 font-medium",
                              remaining <= 10 ? "text-warning" : "text-foreground",
                            )}
                          >
                            {gt("{remaining}% left", { remaining })}
                          </span>
                          {resetsIn ? (
                            <span className="shrink-0 text-muted-foreground/80">· {resetsIn}</span>
                          ) : null}
                        </span>
                      );
                    })}
                  </div>
                </div>
                {hasMenuActions ? (
                  <div className="pointer-events-none relative flex shrink-0 items-center gap-1 ps-6 *:pointer-events-auto @min-[36rem]/providers:ps-0">
                    {!readOnly && status.needsSignIn ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => onFocusInstanceAuth(row.instanceId)}
                      >
                        {status.usesCredentials
                          ? gt("Connect", { $context: "button to connect account credentials" })
                          : gt("Sign in", { $context: "button to sign into provider account" })}
                      </Button>
                    ) : null}
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={gt("Account actions for {account}", {
                              account: displayName,
                            })}
                          />
                        }
                      >
                        <MoreVerticalIcon />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        {!readOnly ? (
                          <MenuItem onClick={() => onFocusInstanceAuth(row.instanceId)}>
                            {status.isSignedIn
                              ? gt("Re-authenticate")
                              : status.usesCredentials
                                ? gt("Connect", {
                                    $context: "button to connect account credentials",
                                  })
                                : gt("Sign in", {
                                    $context: "button to sign into provider account",
                                  })}
                          </MenuItem>
                        ) : null}
                        {canSetAsDefault ? (
                          <MenuItem onClick={() => setAccountAsDefault(row.instanceId)}>
                            <T>Set as default</T>
                          </MenuItem>
                        ) : null}
                        {!readOnly ? (
                          <MenuItem
                            onClick={() =>
                              setRenamingTarget({
                                instanceId: row.instanceId,
                                instance,
                                driverLabel,
                              })
                            }
                          >
                            {gt("Rename", { $context: "verb, rename provider account" })}
                          </MenuItem>
                        ) : null}
                        <MenuItem onClick={() => onFocusInstanceDetail(row.instanceId)}>
                          <T>Configure</T>
                        </MenuItem>
                        {canRemove || canReset ? <MenuSeparator /> : null}
                        {canRemove ? (
                          <MenuItem
                            variant="destructive"
                            onClick={() => void onDeleteInstance(row.instanceId, instance)}
                          >
                            {gt("Remove", { $context: "verb, remove provider account" })}
                          </MenuItem>
                        ) : null}
                        {canReset ? (
                          <MenuItem
                            variant="destructive"
                            onClick={() => void onResetDefaultInstance(row.driver)}
                          >
                            <T>Reset to default</T>
                          </MenuItem>
                        ) : null}
                      </MenuPopup>
                    </Menu>
                  </div>
                ) : null}
              </div>
            );
          })
        )}

        <SettingsRow
          title={gt("Default account & model")}
          description={
            settings.defaultModelSelection === null
              ? gt("Used for new threads on {environment} (automatic). Projects can override it.", {
                  environment: environmentLabel,
                })
              : gt("Used for new threads on {environment}. Projects can override it.", {
                  environment: environmentLabel,
                })
          }
          status={defaultPresentation.providerNote}
          managed={capabilities.defaultModelLockReason}
          resetAction={
            settings.defaultModelSelection !== null && canEditDefaultModel ? (
              <SettingResetButton
                ariaLabel={gt("Reset default account and model to automatic")}
                onClick={() => setDefaultModel(null)}
              />
            ) : null
          }
          control={
            defaultSelection ? (
              <div
                inert={!canEditDefaultModel}
                aria-disabled={!canEditDefaultModel || undefined}
                className={cn(
                  "flex min-w-0 flex-wrap items-center justify-end gap-1.5",
                  !canEditDefaultModel && "opacity-50 select-none",
                )}
              >
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={defaultSelection.instanceId}
                  model={defaultSelection.model}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={modelOptionsByInstance}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  triggerAriaLabel={gt("Default account and model")}
                  disabled={!canEditDefaultModel}
                  onOpenProviderSetup={(instanceId) => onFocusInstanceAuth(instanceId)}
                  onInstanceModelChange={(instanceId, model) =>
                    setDefaultModel(pickModelSelection(defaultSelection, instanceId, model))
                  }
                />
                {!defaultPresentation.providerNote && activeDefaultEntry ? (
                  <TraitsPicker
                    provider={activeDefaultEntry.driverKind}
                    models={activeDefaultEntry.models}
                    model={defaultSelection.model}
                    modelOptions={defaultSelection.options ?? []}
                    allowPromptInjectedEffort={false}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    onModelOptionsChange={(options) =>
                      setDefaultModel(
                        createModelSelection(
                          defaultSelection.instanceId,
                          defaultSelection.model,
                          options,
                        ),
                      )
                    }
                  />
                ) : null}
              </div>
            ) : (
              <span className="text-sm text-muted-foreground">
                <T>No providers available</T>
              </span>
            )
          }
        />
      </SettingsSection>

      {addFlow?.kind === "codex-chatgpt" && !readOnly ? (
        <AddManagedCodexAccountDialog
          environmentId={environmentId}
          onClose={() => setAddFlow(null)}
          onAccountCreated={(instanceId) => {
            onSelectInstance(instanceId);
          }}
        />
      ) : null}

      {addFlow?.kind === "provider-wizard" && !readOnly ? (
        <AddProviderInstanceDialog
          open
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          initialDriver={addFlow.driver}
          initialWizardStep={1}
          initialConfig={addFlow.config}
          initialLabel={addFlow.label}
          onOpenChange={(open) => {
            if (!open) setAddFlow(null);
          }}
          onCreated={(instanceId) => {
            setAddFlow(null);
            onFocusInstanceAuth(instanceId);
          }}
        />
      ) : null}

      {renamingTarget && !readOnly ? (
        <RenameAccountDialog
          key={renamingTarget.instanceId}
          target={renamingTarget}
          readOnly={readOnly}
          onClose={() => setRenamingTarget(null)}
          onSave={onUpdateInstance}
        />
      ) : null}
    </>
  );
}
