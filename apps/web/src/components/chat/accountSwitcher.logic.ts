import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection, resolveSelectableModel } from "@t3tools/shared/model";
import {
  accountUsageWindows,
  exhaustedUsageWindow,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { getProviderModelCapabilities } from "../../providerModels";
import { getStartedThreadModelChangeBlockReason } from "../ChatView.logic";
import { getDisplayModelName, type ModelEsque } from "./providerIconUtils";

function resolveSelectedModelOption(input: {
  readonly driverKind: ProviderDriverKind;
  readonly model: string;
  readonly options: ReadonlyArray<ModelEsque>;
}): ModelEsque | undefined {
  if (input.driverKind === "antigravity" && input.model === ANTIGRAVITY_DEFAULT_MODEL) {
    const availableModels = input.options.filter(
      (option) => option.slug !== ANTIGRAVITY_DEFAULT_MODEL && !option.isUnavailable,
    );
    return (
      availableModels.find((option) => option.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL)) ??
      availableModels.find((option) => option.isDefault)
    );
  }
  return input.options.find((option) => option.slug === input.model);
}

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

const METERED_AUTH_TYPES = new Set([
  "apiKey",
  "api_key",
  "amazonBedrock",
  "gemini-api-key",
  "agent-platform",
  "customEndpoint",
]);

function isAccountSwitcherDriver(driver: ProviderDriverKind): boolean {
  return driver === "codex" || driver === "antigravity";
}

export function isPotentiallyMeteredAccount(provider: ServerProvider): boolean {
  const authType = provider.auth.type?.trim();
  if (authType && METERED_AUTH_TYPES.has(authType)) {
    return true;
  }
  if (provider.auth.endpoint !== undefined) {
    return true;
  }
  return provider.usageLimits?.unavailable?.reason === "unsupported";
}

export interface AccountQuotaSummary {
  readonly windows: readonly ServerProviderUsageWindow[];
  readonly limitingWindow: ServerProviderUsageWindow | null;
  readonly limitingRemainingPercent: number | null;
  readonly isExhausted: boolean;
}

export function resolveAccountQuota(
  provider: ServerProvider,
  model: string | undefined,
  now: number,
): AccountQuotaSummary {
  const windows = accountUsageWindows(provider, model, now);
  if (windows.length === 0) {
    return {
      windows,
      limitingWindow: null,
      limitingRemainingPercent: null,
      isExhausted: false,
    };
  }
  let limitingWindow = windows[0]!;
  let limitingRemainingPercent = remainingPercent(limitingWindow);
  for (let index = 1; index < windows.length; index += 1) {
    const candidate = windows[index]!;
    const candidateRemaining = remainingPercent(candidate);
    if (
      candidateRemaining < limitingRemainingPercent ||
      (candidateRemaining === limitingRemainingPercent &&
        WINDOW_KIND_ORDER[candidate.kind] < WINDOW_KIND_ORDER[limitingWindow.kind])
    ) {
      limitingWindow = candidate;
      limitingRemainingPercent = candidateRemaining;
    }
  }
  return {
    windows,
    limitingWindow,
    limitingRemainingPercent,
    isExhausted: exhaustedUsageWindow(provider, now, model) !== undefined,
  };
}

export function nextAccountQuotaResetMs(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  now: number,
): number | null {
  let earliest: number | null = null;
  for (const entry of entries) {
    if (!isAccountSwitcherDriver(entry.driverKind)) continue;
    for (const window of entry.snapshot.usageLimits?.windows ?? []) {
      if (!window.resetsAt) continue;
      const at = Date.parse(window.resetsAt);
      if (!Number.isFinite(at) || at <= now) continue;
      if (earliest === null || at < earliest) {
        earliest = at;
      }
    }
  }
  return earliest;
}

export function resolveCompatibleModelOptions(input: {
  readonly targetEntry: ProviderInstanceEntry;
  readonly targetModelSlug: string;
  readonly currentOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): {
  readonly options: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly droppedCount: number;
} {
  const source = input.currentOptions ?? [];
  if (source.length === 0) {
    return { options: undefined, droppedCount: 0 };
  }
  const caps = getProviderModelCapabilities(
    input.targetEntry.models,
    input.targetModelSlug,
    input.targetEntry.driverKind,
  );
  const descriptors = new Map(
    (caps.optionDescriptors ?? []).map((descriptor) => [descriptor.id, descriptor] as const),
  );
  const compatible: ProviderOptionSelection[] = [];
  for (const option of source) {
    const descriptor = descriptors.get(option.id);
    if (!descriptor) continue;
    if (descriptor.type === "boolean") {
      if (typeof option.value === "boolean") {
        compatible.push({ id: option.id, value: option.value });
      }
      continue;
    }
    if (typeof option.value !== "string") continue;
    if (descriptor.promptInjectedValues?.includes(option.value)) continue;
    if (
      descriptor.options.length === 0 ||
      descriptor.options.some((choice) => choice.id === option.value)
    ) {
      compatible.push({ id: option.id, value: option.value });
    }
  }
  return {
    options: compatible.length > 0 ? compatible : undefined,
    droppedCount: source.length - compatible.length,
  };
}

function resolveAccountSwitchSessionBlockReason(
  input: {
    readonly canOperateThread: boolean;
    readonly hasActiveRun: boolean;
    readonly hasQueuedRuns: boolean;
    readonly isEditingQueuedMessage: boolean;
    readonly isSendBusy: boolean;
    readonly hasPendingRequests: boolean;
  },
  resolve: MessageResolver = m,
): string | null {
  if (!input.canOperateThread) {
    return resolve(msg("This connection cannot change accounts."));
  }
  if (input.isEditingQueuedMessage) {
    return resolve(msg("Finish editing the queued message before switching accounts."));
  }
  if (input.hasActiveRun || input.isSendBusy) {
    return resolve(msg("Wait for the active run to finish before switching accounts."));
  }
  if (input.hasQueuedRuns) {
    return resolve(msg("Wait for queued messages to finish before switching accounts."));
  }
  if (input.hasPendingRequests) {
    return resolve(msg("Resolve the pending request before switching accounts."));
  }
  return null;
}

export type AccountCandidateSwitchability =
  | { readonly kind: "current" }
  | {
      readonly kind: "switchable";
      readonly modelSelection: ModelSelection;
      readonly targetModelName: string;
      readonly droppedOptions: boolean;
    }
  | { readonly kind: "unsupported_model"; readonly reason: string }
  | { readonly kind: "disabled"; readonly reason: string };

export interface AccountSwitcherCandidate {
  readonly entry: ProviderInstanceEntry;
  readonly isCurrent: boolean;
  readonly quota: AccountQuotaSummary;
  readonly isPotentiallyMetered: boolean;
  readonly authLabel: string | null;
  readonly email: string | null;
  readonly switchability: AccountCandidateSwitchability;
}

export interface AccountSwitcherState {
  readonly visible: boolean;
  readonly activeAccount: AccountSwitcherCandidate | null;
  readonly accounts: readonly AccountSwitcherCandidate[];
  readonly availableBannerTargets: readonly AccountSwitcherCandidate[];
  readonly sessionBlockReason: string | null;
  readonly currentModelSlug: string | null;
  readonly currentModelName: string | null;
  readonly now: number;
}

const HIDDEN_STATE = (now: number): AccountSwitcherState => ({
  visible: false,
  activeAccount: null,
  accounts: [],
  availableBannerTargets: [],
  sessionBlockReason: null,
  currentModelSlug: null,
  currentModelName: null,
  now,
});

export function resolveAccountSwitcherState(
  input: {
    readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
    readonly selectedInstanceId: ProviderInstanceId;
    readonly selectedModel: string;
    readonly currentModelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined;
    readonly settings: UnifiedSettings;
    readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null;
    readonly lockedProvider: ProviderDriverKind | null;
    readonly lockedContinuationGroupKey: string | null;
    readonly hasStartedSession: boolean;
    readonly supportsProviderSwitchingViaHandoff: boolean;
    readonly currentModelSelection: ModelSelection | null;
    readonly currentProviderInstanceId: ProviderInstanceId | null;
    readonly canOperateThread: boolean;
    readonly hasActiveRun: boolean;
    readonly hasQueuedRuns: boolean;
    readonly isEditingQueuedMessage: boolean;
    readonly isSendBusy: boolean;
    readonly hasPendingRequests: boolean;
    readonly now: number;
  },
  resolve: MessageResolver = m,
): AccountSwitcherState {
  if (input.multipleModelSelections !== null) {
    return HIDDEN_STATE(input.now);
  }
  const activeEntry =
    input.providerInstanceEntries.find((entry) => entry.instanceId === input.selectedInstanceId) ??
    null;
  if (!activeEntry || !isAccountSwitcherDriver(activeEntry.driverKind)) {
    return HIDDEN_STATE(input.now);
  }
  const sameDriverEntries = input.providerInstanceEntries.filter(
    (entry) =>
      entry.driverKind === activeEntry.driverKind &&
      (entry.enabled || entry.instanceId === activeEntry.instanceId),
  );
  if (sameDriverEntries.length < 2) {
    return HIDDEN_STATE(input.now);
  }

  const activeModelOptions = getAppModelOptionsForInstance(
    input.settings,
    activeEntry,
    input.selectedModel,
  );
  const resolvedActiveModel = resolveSelectedModelOption({
    driverKind: activeEntry.driverKind,
    model: input.selectedModel,
    options: activeModelOptions,
  });
  const concreteModelSlug =
    resolvedActiveModel &&
    !(
      activeEntry.driverKind === "antigravity" &&
      resolvedActiveModel.slug === ANTIGRAVITY_DEFAULT_MODEL
    )
      ? resolvedActiveModel.slug
      : input.selectedModel &&
          !(
            activeEntry.driverKind === "antigravity" &&
            input.selectedModel === ANTIGRAVITY_DEFAULT_MODEL
          )
        ? input.selectedModel
        : null;
  const currentModelName = resolvedActiveModel
    ? getDisplayModelName(resolvedActiveModel)
    : concreteModelSlug;
  const modelForUsage = concreteModelSlug ?? undefined;
  const sessionBlockReason = resolveAccountSwitchSessionBlockReason(input, resolve);

  const accounts: AccountSwitcherCandidate[] = sameDriverEntries.map((entry) => {
    const isCurrent = entry.instanceId === activeEntry.instanceId;
    const quota = resolveAccountQuota(entry.snapshot, modelForUsage, input.now);
    const isPotentiallyMetered = isPotentiallyMeteredAccount(entry.snapshot);
    const authLabel = entry.snapshot.auth.label?.trim() || null;
    const email = entry.snapshot.auth.email?.trim() || null;

    let switchability: AccountCandidateSwitchability;
    if (isCurrent) {
      switchability = { kind: "current" };
    } else if (sessionBlockReason !== null) {
      switchability = { kind: "disabled", reason: sessionBlockReason };
    } else if (!entry.enabled) {
      switchability = { kind: "disabled", reason: resolve(msg("Disabled for this project.")) };
    } else if (!entry.isAvailable) {
      switchability = {
        kind: "disabled",
        reason: entry.snapshot.unavailableReason ?? resolve(msg("Account is unavailable.")),
      };
    } else if (!entry.installed) {
      switchability = {
        kind: "disabled",
        reason: resolve(msg("Provider CLI is not installed.")),
      };
    } else if (entry.snapshot.auth.status === "unauthenticated") {
      switchability = { kind: "disabled", reason: resolve(msg("Sign in required.")) };
    } else if (!isProviderInstancePickerReady(entry)) {
      switchability = {
        kind: "disabled",
        reason: entry.snapshot.message ?? resolve(msg("Account is not ready.")),
      };
    } else if (
      !input.supportsProviderSwitchingViaHandoff &&
      input.lockedProvider !== null &&
      input.lockedProvider !== entry.driverKind
    ) {
      switchability = {
        kind: "disabled",
        reason: resolve(
          msg("This thread does not support switching accounts after it has started."),
        ),
      };
    } else if (
      !input.supportsProviderSwitchingViaHandoff &&
      input.lockedContinuationGroupKey !== null &&
      entry.continuationGroupKey !== undefined &&
      entry.continuationGroupKey !== input.lockedContinuationGroupKey
    ) {
      switchability = {
        kind: "disabled",
        reason: resolve(
          msg("This thread does not support switching accounts after it has started."),
        ),
      };
    } else {
      const startedBlock = input.currentModelSelection
        ? getStartedThreadModelChangeBlockReason(
            {
              hasStartedSession: input.hasStartedSession,
              supportsProviderSwitchingViaHandoff: input.supportsProviderSwitchingViaHandoff,
              currentModelSelection: input.currentModelSelection,
              currentProviderInstanceId: input.currentProviderInstanceId,
              nextModelSelection: createModelSelection(
                entry.instanceId,
                concreteModelSlug ?? input.selectedModel,
              ),
            },
            resolve,
          )
        : null;
      if (startedBlock !== null) {
        switchability = { kind: "disabled", reason: startedBlock.description };
      } else if (concreteModelSlug === null) {
        switchability = {
          kind: "unsupported_model",
          reason: resolve(msg("Choose a model first to switch accounts.")),
        };
      } else {
        const targetOptions = getAppModelOptionsForInstance(input.settings, entry).filter(
          (option) =>
            !option.isUnavailable &&
            !(entry.driverKind === "antigravity" && option.slug === ANTIGRAVITY_DEFAULT_MODEL),
        );
        const targetModelSlug = resolveSelectableModel(
          entry.driverKind,
          concreteModelSlug,
          targetOptions,
        );
        if (targetModelSlug === null) {
          switchability = {
            kind: "unsupported_model",
            reason: resolve(
              msg("{model} is not available on this account.", {
                model: currentModelName ?? concreteModelSlug,
              }),
            ),
          };
        } else {
          const compatible = resolveCompatibleModelOptions({
            targetEntry: entry,
            targetModelSlug,
            currentOptions: input.currentModelOptions,
          });
          const matchedOption = targetOptions.find((option) => option.slug === targetModelSlug);
          const targetModelName = matchedOption
            ? getDisplayModelName(matchedOption)
            : (currentModelName ?? targetModelSlug);
          switchability = {
            kind: "switchable",
            modelSelection: createModelSelection(
              entry.instanceId,
              targetModelSlug,
              compatible.options,
            ),
            targetModelName,
            droppedOptions: compatible.droppedCount > 0,
          };
        }
      }
    }

    return {
      entry,
      isCurrent,
      quota,
      isPotentiallyMetered,
      authLabel,
      email,
      switchability,
    };
  });

  const activeAccount = accounts.find((candidate) => candidate.isCurrent) ?? null;
  const availableBannerTargets = accounts
    .filter(
      (candidate) => candidate.switchability.kind === "switchable" && !candidate.quota.isExhausted,
    )
    .toSorted((left, right) => {
      const leftMetered = left.isPotentiallyMetered ? 1 : 0;
      const rightMetered = right.isPotentiallyMetered ? 1 : 0;
      if (leftMetered !== rightMetered) return leftMetered - rightMetered;
      const leftPercent = left.quota.limitingRemainingPercent ?? -1;
      const rightPercent = right.quota.limitingRemainingPercent ?? -1;
      return rightPercent - leftPercent;
    });

  return {
    visible: true,
    activeAccount,
    accounts,
    availableBannerTargets,
    sessionBlockReason,
    currentModelSlug: concreteModelSlug,
    currentModelName,
    now: input.now,
  };
}
