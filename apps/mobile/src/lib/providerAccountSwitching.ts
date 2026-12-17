import { resolvePendingHandoff } from "@t3tools/client-runtime/handoff";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isManagedDriverAllowed,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerConfig as T3ServerConfig,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
  withLegacyUltracodeEffort,
} from "@t3tools/shared/model";
import {
  accountUsageWindows,
  exhaustedUsageWindow,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../i18n/messages";
import { isModelSelectionUnavailable } from "./modelOptions";

export type MultiAccountQuotaDriver = "codex" | "antigravity";

export function isMultiAccountQuotaDriver(
  driver: string | undefined,
): driver is MultiAccountQuotaDriver {
  return driver === "codex" || driver === "antigravity";
}

export function multiAccountDriverLabel(driver: MultiAccountQuotaDriver): string {
  return driver === "codex" ? "Codex" : "Antigravity";
}

export function resolveAccountUsageWindows(
  provider: ServerProvider,
  model: string | undefined,
  now: number,
): readonly ServerProviderUsageWindow[] {
  return accountUsageWindows(provider, model, now);
}

function configuredAntigravityAuthMethod(
  serverConfig: Pick<T3ServerConfig, "settings"> | null | undefined,
  instanceId: ProviderInstanceId,
): string | undefined {
  const config = serverConfig?.settings?.providerInstances[instanceId]?.config;
  if (config === null || typeof config !== "object") return undefined;
  const authMethod = "authMethod" in config ? config.authMethod : undefined;
  return typeof authMethod === "string" ? authMethod : undefined;
}

export function isMeteredBillingProvider(
  provider: Pick<ServerProvider, "driver" | "auth" | "instanceId">,
  serverConfig?: Pick<T3ServerConfig, "settings"> | null,
): boolean {
  if (provider.driver === "codex") {
    return provider.auth.type === "apiKey" || provider.auth.type === "amazonBedrock";
  }
  if (provider.driver === "antigravity") {
    const authType =
      provider.auth.type ?? configuredAntigravityAuthMethod(serverConfig, provider.instanceId);
    return authType === "gemini-api-key" || authType === "agent-platform";
  }
  return provider.auth.type === "apiKey" || provider.auth.type === "api-key";
}

export function buildSwitchedAccountModelSelection(input: {
  readonly currentSelection: ModelSelection;
  readonly targetProvider: ServerProvider;
}): ModelSelection | null {
  const { currentSelection, targetProvider } = input;
  const targetModel = targetProvider.models.find((model) => model.slug === currentSelection.model);
  if (!targetModel) return null;
  if (targetProvider.updateRequiredModels?.some((gated) => gated.slug === currentSelection.model)) {
    return null;
  }
  const baseSelection: ModelSelection = {
    instanceId: targetProvider.instanceId,
    model: targetModel.slug,
  };
  const targetDescriptors = targetModel.capabilities?.optionDescriptors;
  if (
    !currentSelection.options?.length ||
    !targetModel.capabilities ||
    !targetDescriptors?.length
  ) {
    return baseSelection;
  }
  const compatible: ProviderOptionSelection[] = [];
  for (const option of withLegacyUltracodeEffort(targetDescriptors, currentSelection.options)) {
    const descriptor = targetDescriptors.find((candidate) => candidate.id === option.id);
    if (!descriptor) continue;
    if (descriptor.type === "boolean") {
      if (typeof option.value === "boolean") {
        compatible.push({ id: option.id, value: option.value });
      }
      continue;
    }
    if (
      typeof option.value === "string" &&
      !descriptor.promptInjectedValues?.includes(option.value) &&
      (descriptor.options.length === 0 ||
        descriptor.options.some((choice) => choice.id === option.value))
    ) {
      compatible.push({ id: option.id, value: option.value });
    }
  }
  if (compatible.length === 0) return baseSelection;
  const normalized = buildExplicitProviderOptionSelectionsFromDescriptors(
    getProviderOptionDescriptors({
      caps: targetModel.capabilities,
      selections: compatible,
    }),
    compatible,
  );
  return normalized?.length ? { ...baseSelection, options: normalized } : baseSelection;
}

export interface AccountSwitchCandidate {
  readonly provider: ServerProvider;
  readonly displayName: string;
  readonly accentColor: string | undefined;
  readonly billingLabel: string | undefined;
  readonly isCurrent: boolean;
  readonly isMetered: boolean;
  readonly windows: readonly ServerProviderUsageWindow[];
  readonly exhaustedWindow: ServerProviderUsageWindow | undefined;
  readonly nextSelection: ModelSelection | null;
  readonly canSelect: boolean;
  readonly needsHandoff: boolean;
}

export interface SessionAccountSwitchState {
  readonly driver: MultiAccountQuotaDriver;
  readonly driverLabel: string;
  readonly modelSlug: string;
  readonly modelLabel: string;
  readonly current: AccountSwitchCandidate;
  readonly candidates: readonly AccountSwitchCandidate[];
  readonly switchableTargets: readonly AccountSwitchCandidate[];
  readonly canSwitch: boolean;
}

function minimumRemainingPercent(windows: readonly ServerProviderUsageWindow[]): number {
  if (windows.length === 0) return -1;
  return Math.min(...windows.map((window) => remainingPercent(window)));
}

export function resolveSessionAccountSwitchState(input: {
  readonly serverConfig: T3ServerConfig | null | undefined;
  readonly currentSelection: ModelSelection | null | undefined;
  readonly projectId: ProjectId | null;
  readonly lockedProviderInstanceId?: ProviderInstanceId | undefined;
  readonly canOperate: boolean;
  readonly now: number;
  readonly hasThreadHistory: boolean;
  readonly projection?: Pick<ThreadStructure, "runs" | "visibleTurnItems"> | null | undefined;
}): SessionAccountSwitchState | null {
  const { serverConfig, currentSelection } = input;
  if (!serverConfig || !currentSelection) return null;
  const currentProvider = serverConfig.providers.find(
    (provider) => provider.instanceId === currentSelection.instanceId,
  );
  if (!currentProvider || !isMultiAccountQuotaDriver(currentProvider.driver)) return null;
  if (!isManagedDriverAllowed(serverConfig.managedPolicy, currentProvider.driver)) return null;

  const sameDriverProviders = serverConfig.providers.filter(
    (provider) => provider.driver === currentProvider.driver,
  );
  if (sameDriverProviders.length < 2) return null;

  const lockedProvider =
    input.lockedProviderInstanceId !== undefined
      ? serverConfig.providers.find(
          (provider) => provider.instanceId === input.lockedProviderInstanceId,
        )
      : undefined;
  const matchesLock = (candidate: ServerProvider): boolean => {
    if (
      input.lockedProviderInstanceId === undefined ||
      candidate.instanceId === input.lockedProviderInstanceId
    ) {
      return true;
    }
    if (!lockedProvider || candidate.driver !== lockedProvider.driver) return false;
    const groupKey = lockedProvider.continuation?.groupKey;
    if (groupKey) return candidate.continuation?.groupKey === groupKey;
    return candidate.driver !== "antigravity";
  };

  const buildCandidate = (provider: ServerProvider): AccountSwitchCandidate => {
    const isCurrent = provider.instanceId === currentProvider.instanceId;
    const instanceConfig = serverConfig.settings?.providerInstances[provider.instanceId];
    const displayName = resolveProviderInstanceDisplayName({
      instanceId: provider.instanceId,
      driver: provider.driver,
      displayName: provider.displayName ?? instanceConfig?.displayName,
    });
    const accentColor = normalizeProviderAccentColor(
      provider.accentColor ?? instanceConfig?.accentColor,
    );
    const isMetered = isMeteredBillingProvider(provider, serverConfig);
    const windows = resolveAccountUsageWindows(provider, currentSelection.model, input.now);
    const exhaustedWindow = exhaustedUsageWindow(provider, input.now, currentSelection.model);
    const nextSelection = isCurrent
      ? currentSelection
      : buildSwitchedAccountModelSelection({ currentSelection, targetProvider: provider });
    const projectEnabled = serverConfig.settings
      ? resolveProjectProviderInstanceEnabled(
          serverConfig.settings,
          input.projectId,
          provider.instanceId,
        )
      : provider.enabled;
    const canSelect =
      !isCurrent &&
      input.canOperate &&
      projectEnabled &&
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.auth.status !== "unauthenticated" &&
      matchesLock(provider) &&
      nextSelection !== null &&
      !isModelSelectionUnavailable(serverConfig, nextSelection, input.projectId);
    const needsHandoff = (() => {
      if (!input.hasThreadHistory || isCurrent || nextSelection === null) return false;
      if (input.projection != null) {
        return (
          resolvePendingHandoff(input.projection, nextSelection, serverConfig.providers) !== null
        );
      }
      return (
        currentProvider.continuation?.groupKey === undefined ||
        currentProvider.continuation.groupKey !== provider.continuation?.groupKey
      );
    })();
    return {
      provider,
      displayName,
      accentColor,
      billingLabel: provider.auth.label,
      isCurrent,
      isMetered,
      windows,
      exhaustedWindow,
      nextSelection,
      canSelect,
      needsHandoff,
    };
  };

  const indexed = sameDriverProviders.map((provider, index) => ({
    index,
    candidate: buildCandidate(provider),
  }));
  const currentEntry = indexed.find((entry) => entry.candidate.isCurrent);
  if (!currentEntry) return null;

  const switchableEntries = indexed
    .filter((entry) => entry.candidate.canSelect)
    .sort((left, right) => {
      const leftExhausted = left.candidate.exhaustedWindow !== undefined ? 1 : 0;
      const rightExhausted = right.candidate.exhaustedWindow !== undefined ? 1 : 0;
      if (leftExhausted !== rightExhausted) return leftExhausted - rightExhausted;
      const leftMetered = left.candidate.isMetered ? 1 : 0;
      const rightMetered = right.candidate.isMetered ? 1 : 0;
      if (leftMetered !== rightMetered) return leftMetered - rightMetered;
      const leftMin = minimumRemainingPercent(left.candidate.windows);
      const rightMin = minimumRemainingPercent(right.candidate.windows);
      if (leftMin !== rightMin) return rightMin - leftMin;
      return left.index - right.index;
    });

  if (switchableEntries.length === 0) return null;

  const currentModel = currentProvider.models.find(
    (model) => model.slug === currentSelection.model,
  );
  const switchableTargets = switchableEntries.map((entry) => entry.candidate);
  return {
    driver: currentProvider.driver,
    driverLabel: multiAccountDriverLabel(currentProvider.driver),
    modelSlug: currentSelection.model,
    modelLabel: currentModel?.name ?? currentSelection.model,
    current: currentEntry.candidate,
    candidates: [currentEntry.candidate, ...switchableTargets],
    switchableTargets,
    canSwitch: switchableTargets.length > 0,
  };
}

export function formatAccountQuotaSummary(
  input: {
    readonly provider: ServerProvider;
    readonly serverConfig?: Pick<T3ServerConfig, "settings"> | null;
    readonly model: string | undefined;
    readonly now: number;
    readonly maxWindows?: number;
  },
  resolve: MessageResolver = m,
): string | null {
  const { provider, model, now, maxWindows = 2 } = input;
  const exhausted = exhaustedUsageWindow(provider, now, model);
  if (exhausted) {
    const reset = formatResetsIn(exhausted, now, resolve, "full");
    return reset
      ? resolve(msg("Limit reached · {reset}", { reset }))
      : resolve(msg("Limit reached"));
  }
  const windows = resolveAccountUsageWindows(provider, model, now);
  if (windows.length > 0) {
    return windows
      .slice(0, maxWindows)
      .map((window) =>
        resolve(
          msg("{label} {percent}% left", {
            label: window.label,
            percent: remainingPercent(window),
          }),
        ),
      )
      .join(" · ");
  }
  if (isMeteredBillingProvider(provider, input.serverConfig)) {
    return resolve(msg("Pay-as-you-go"));
  }
  if (provider.usageLimits?.externalUsage) {
    return provider.auth.label ?? resolve(msg("Managed externally"));
  }
  if (
    provider.usageLimits &&
    !(
      provider.usageLimits.unavailable?.reason === "unsupported" &&
      !provider.usageLimits.unavailable.message
    )
  ) {
    return limitsNotice(provider.usageLimits, resolve);
  }
  return null;
}

export function buildAccountSwitchConfirmation(
  input: {
    readonly fromName: string;
    readonly target: AccountSwitchCandidate;
    readonly modelLabel: string;
    readonly serverConfig?: Pick<T3ServerConfig, "settings"> | null;
    readonly activeThreadBusy: boolean;
    readonly queueCount: number;
    readonly hasThreadHistory: boolean;
    readonly now: number;
  },
  resolve: MessageResolver = m,
): {
  readonly title: string;
  readonly message: string;
  readonly confirmText: string;
} {
  const { target, fromName, modelLabel, now } = input;
  const paragraphs: string[] = [];

  if (input.hasThreadHistory && target.needsHandoff) {
    paragraphs.push(
      resolve(
        msg(
          "Switching from {from} to {to} keeps {model} and hands off conversation context across accounts on your next message.",
          { from: fromName, to: target.displayName, model: modelLabel },
        ),
      ),
    );
  } else if (input.hasThreadHistory) {
    paragraphs.push(
      resolve(
        msg("Your next message will use {to} with {model}.", {
          to: target.displayName,
          model: modelLabel,
        }),
      ),
    );
  } else {
    paragraphs.push(
      resolve(
        msg("New messages in this draft will use {to} with {model}.", {
          to: target.displayName,
          model: modelLabel,
        }),
      ),
    );
  }

  if (input.activeThreadBusy || input.queueCount > 0) {
    paragraphs.push(
      resolve(
        msg(
          "Running and queued work will continue without interruption. Nothing will be resent automatically.",
        ),
      ),
    );
  } else if (input.hasThreadHistory) {
    paragraphs.push(
      resolve(msg("Nothing will be resent automatically. Send your next message when ready.")),
    );
  }

  const quotaSummary = formatAccountQuotaSummary(
    {
      provider: target.provider,
      serverConfig: input.serverConfig,
      model: target.nextSelection?.model,
      now,
    },
    resolve,
  );
  if (target.exhaustedWindow && quotaSummary) {
    paragraphs.push(
      resolve(
        msg("Quota warning: {account} is currently at its usage limit ({summary}).", {
          account: target.displayName,
          summary: quotaSummary,
        }),
      ),
    );
  } else if (target.windows.length > 0 && quotaSummary) {
    paragraphs.push(
      resolve(
        msg("Available quota on {account}: {summary}.", {
          account: target.displayName,
          summary: quotaSummary,
        }),
      ),
    );
  }

  if (target.isMetered) {
    paragraphs.push(
      target.billingLabel
        ? resolve(
            msg(
              "Billing risk: {account} uses pay-as-you-go billing ({plan}) and may incur per-use API or cloud charges.",
              { account: target.displayName, plan: target.billingLabel },
            ),
          )
        : resolve(
            msg(
              "Billing risk: {account} uses pay-as-you-go billing and may incur per-use API or cloud charges.",
              { account: target.displayName },
            ),
          ),
    );
  } else {
    paragraphs.push(
      resolve(
        msg(
          "Billing notice: verify the plan for {account} before sending, as API keys or pay-as-you-go accounts incur per-use charges.",
          { account: target.displayName },
        ),
      ),
    );
  }

  return {
    title: resolve(msg("Switch to {account}?", { account: target.displayName })),
    message: paragraphs.join("\n\n"),
    confirmText: resolve(msg("Switch account")),
  };
}
