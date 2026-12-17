import {
  ANTIGRAVITY_AUTH_METHODS,
  disallowedProviderMessage,
  isManagedDriverAllowed,
  isManagedSettingPath,
  ProviderDriverKind,
  type AntigravityAuthMethod,
  type ManagedPolicySummary,
  type ModelSelection,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { accountUsageWindows, usesChatGptSharing } from "@t3tools/shared/usageLimits";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { getDefaultProviderInstanceModel } from "../../providerInstances";
import { managedInstanceLocks } from "../../state/managedPolicy";
import { readCodexSetupMode } from "./CodexSetupSection.logic";
import {
  getProviderStatusKey,
  getProviderSummary,
  providerAuthLabel,
  type ProviderStatusKey,
} from "./providerStatus";

export const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");
export const ANTIGRAVITY_DRIVER_KIND = ProviderDriverKind.make("antigravity");

const WINDOW_KIND_ORDER: Readonly<Record<ServerProviderUsageWindow["kind"], number>> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function isUnifiedAccountDriver(driver: ProviderDriverKind): boolean {
  return driver === CODEX_DRIVER_KIND || driver === ANTIGRAVITY_DRIVER_KIND;
}

export type AccountBillingKind = "subscription" | "pay-per-use" | "custom";

export interface AccountBillingPresentation {
  readonly label: string;
  readonly kind: AccountBillingKind;
}

function readExplicitAntigravityAuthMethod(config: unknown): AntigravityAuthMethod | null {
  const value =
    config !== null && typeof config === "object" && "authMethod" in config
      ? config.authMethod
      : undefined;
  return ANTIGRAVITY_AUTH_METHODS.find((method) => method.value === value)?.value ?? null;
}

function parseAntigravityAuthMethod(value: string | undefined): AntigravityAuthMethod | null {
  if (!value) return null;
  return ANTIGRAVITY_AUTH_METHODS.find((method) => method.value === value)?.value ?? null;
}

function resolveEffectiveAntigravityAuthMethod(
  config: unknown,
  liveProvider: ServerProvider | undefined,
): AntigravityAuthMethod {
  return (
    readExplicitAntigravityAuthMethod(config) ??
    parseAntigravityAuthMethod(liveProvider?.auth.type) ??
    "oauth-personal"
  );
}

export function resolveAccountBilling(
  input: {
    readonly driver: ProviderDriverKind;
    readonly config: unknown;
    readonly liveProvider: ServerProvider | undefined;
  },
  resolve: MessageResolver = m,
): AccountBillingPresentation | null {
  if (input.driver === ANTIGRAVITY_DRIVER_KIND) {
    const method = resolveEffectiveAntigravityAuthMethod(input.config, input.liveProvider);
    switch (method) {
      case "oauth-personal":
        return {
          label: resolve(msg("Google subscription")),
          kind: "subscription",
        };
      case "oauth-business":
        return {
          label: resolve(msg("Gemini Enterprise · Subscription")),
          kind: "subscription",
        };
      case "agent-platform":
        return {
          label: resolve(msg("Vertex AI · Pay-per-use")),
          kind: "pay-per-use",
        };
      case "gemini-api-key":
        return {
          label: resolve(msg("Gemini API key · Pay-per-use")),
          kind: "pay-per-use",
        };
    }
  }

  if (input.driver === CODEX_DRIVER_KIND) {
    const auth = input.liveProvider?.auth;
    if (auth?.type === "customEndpoint") {
      return {
        label: providerAuthLabel(auth, resolve) ?? resolve(msg("Custom API endpoint")),
        kind: "custom",
      };
    }
    if (auth?.type === "apiKey") {
      return {
        label: resolve(msg("OpenAI API key · Pay-per-use")),
        kind: "pay-per-use",
      };
    }
    if (auth?.type === "amazonBedrock") {
      return {
        // oxlint-disable-next-line t3code/no-untranslated-copy -- AWS product name
        label: auth.label?.trim() || "Amazon Bedrock",
        kind: "pay-per-use",
      };
    }
    if (auth?.type === "chatgpt" || usesChatGptSharing(input.liveProvider)) {
      return {
        label: auth?.label?.trim() || resolve(msg("ChatGPT subscription")),
        kind: "subscription",
      };
    }
    if (readCodexSetupMode(input.config) === "managed") {
      return {
        label: resolve(msg("ChatGPT subscription")),
        kind: "subscription",
      };
    }
    if (auth?.label?.trim()) {
      return {
        label: auth.label.trim(),
        kind: "custom",
      };
    }
  }

  return null;
}

/**
 * Applicable non-expired usage windows with a finite percentage for one account.
 * Returns empty when limits are absent, unsupported, disabled, or failed to probe.
 */
export function selectAccountUsageWindows(
  provider: ServerProvider | undefined,
  now: number,
): readonly ServerProviderUsageWindow[] {
  if (!provider?.enabled) return [];
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable !== undefined) return [];
  return accountUsageWindows(provider, undefined, now).toSorted(
    (left, right) => WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind],
  );
}

export interface AccountStatusPresentation {
  readonly statusKey: ProviderStatusKey;
  readonly label: string;
  readonly detail: string | null;
  readonly needsSignIn: boolean;
  readonly isSignedIn: boolean;
  readonly usesCredentials: boolean;
}

export function resolveAccountStatus(
  input: {
    readonly driver: ProviderDriverKind;
    readonly config: unknown;
    readonly enabled: boolean;
    readonly liveProvider: ServerProvider | undefined;
  },
  resolve: MessageResolver = m,
): AccountStatusPresentation {
  const effectiveProvider = input.liveProvider
    ? { ...input.liveProvider, enabled: input.enabled }
    : undefined;
  const statusKey: ProviderStatusKey = input.enabled
    ? getProviderStatusKey(effectiveProvider)
    : "disabled";
  const summary = input.enabled
    ? getProviderSummary(effectiveProvider, resolve)
    : { headline: resolve(msg("Disabled", { $context: "provider status" })), detail: null };
  const antigravityMethod =
    input.driver === ANTIGRAVITY_DRIVER_KIND
      ? resolveEffectiveAntigravityAuthMethod(input.config, input.liveProvider)
      : null;
  const usesCredentials =
    antigravityMethod === "gemini-api-key" || antigravityMethod === "agent-platform";
  const isSignedIn = input.enabled && input.liveProvider?.auth.status === "authenticated";
  const antigravityUnchecked =
    input.enabled &&
    input.driver === ANTIGRAVITY_DRIVER_KIND &&
    input.liveProvider?.installed === true &&
    input.liveProvider.auth.status === "unknown" &&
    !usesCredentials;
  const needsSignIn =
    input.enabled &&
    (input.liveProvider?.auth.status === "unauthenticated" || antigravityUnchecked);

  let label = summary.headline;
  if (input.enabled && input.liveProvider?.auth.status === "authenticated") {
    if (input.liveProvider.status === "ready") {
      label = usesCredentials
        ? resolve(msg("Connected", { $context: "provider account status" }))
        : resolve(msg("Signed in", { $context: "provider account status" }));
    }
  } else if (input.enabled && input.liveProvider?.auth.status === "unauthenticated") {
    label = usesCredentials
      ? resolve(msg("Not connected", { $context: "provider account status" }))
      : resolve(msg("Not signed in", { $context: "provider account status" }));
  }

  return {
    statusKey,
    label,
    detail: summary.detail,
    needsSignIn,
    isSignedIn,
    usesCredentials,
  };
}

export function resolveAccountDefaultModelSlug(input: {
  readonly instanceId: ProviderInstanceId;
  readonly serverProviders: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
}): string | null {
  const options = getCustomModelOptionsByInstance(input.settings, input.serverProviders).get(
    input.instanceId,
  );
  const firstAvailable =
    options?.find((option) => option.isDefault && !option.isUnavailable)?.slug ??
    options?.find((option) => !option.isUnavailable)?.slug;
  return (
    firstAvailable ??
    getDefaultProviderInstanceModel(input.serverProviders, input.instanceId) ??
    null
  );
}

export function resolveAccountDisplayName(
  instance: ProviderInstanceConfig,
  driverLabel: string,
): string {
  return instance.displayName?.trim() || driverLabel;
}

export interface AccountCapabilities {
  readonly canAddCodex: boolean;
  readonly canAddAntigravity: boolean;
  readonly codexDisallowedReason: string | undefined;
  readonly antigravityDisallowedReason: string | undefined;
  readonly codexSetupModeLocked: boolean;
  readonly antigravityAuthMethodLocked: boolean;
  readonly defaultModelLocked: boolean;
  readonly defaultModelLockReason: string | undefined;
}

export function resolveAccountCapabilities(
  input: {
    readonly readOnly: boolean;
    readonly managedPolicy: ManagedPolicySummary | undefined;
  },
  resolve: MessageResolver = m,
): AccountCapabilities {
  const codexAllowed = isManagedDriverAllowed(input.managedPolicy, CODEX_DRIVER_KIND);
  const antigravityAllowed = isManagedDriverAllowed(input.managedPolicy, ANTIGRAVITY_DRIVER_KIND);
  const codexLocks = managedInstanceLocks(input.managedPolicy, CODEX_DRIVER_KIND, resolve);
  const antigravityLocks = managedInstanceLocks(
    input.managedPolicy,
    ANTIGRAVITY_DRIVER_KIND,
    resolve,
  );
  const defaultModelLocked = isManagedSettingPath(input.managedPolicy, "defaultModelSelection");
  return {
    canAddCodex: !input.readOnly && codexAllowed,
    canAddAntigravity: !input.readOnly && antigravityAllowed,
    codexDisallowedReason: codexAllowed
      ? undefined
      : disallowedProviderMessage(input.managedPolicy?.organization, "Codex"),
    antigravityDisallowedReason: antigravityAllowed
      ? undefined
      : disallowedProviderMessage(input.managedPolicy?.organization, "Antigravity"),
    codexSetupModeLocked: codexLocks?.configKeys.has("setupMode") === true,
    antigravityAuthMethodLocked: antigravityLocks?.configKeys.has("authMethod") === true,
    defaultModelLocked,
    defaultModelLockReason:
      defaultModelLocked && input.managedPolicy
        ? resolve(
            msg("Managed by {organization}.", { organization: input.managedPolicy.organization }),
          )
        : undefined,
  };
}

export function isExplicitDefaultAccount(
  savedDefault: ModelSelection | null,
  instanceId: ProviderInstanceId,
): boolean {
  return savedDefault?.instanceId === instanceId;
}
