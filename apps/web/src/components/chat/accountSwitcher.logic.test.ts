import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelCapabilities, createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  isPotentiallyMeteredAccount,
  nextAccountQuotaResetMs,
  resolveAccountQuota,
  resolveAccountSwitcherState,
  resolveCompatibleModelOptions,
} from "./accountSwitcher.logic";

const NOW = Date.parse("2026-10-01T12:00:00.000Z");
const CHECKED_AT = "2026-10-01T11:55:00.000Z";
const FUTURE_RESET = "2026-10-01T16:00:00.000Z";
const PAST_RESET = "2026-10-01T11:00:00.000Z";

const codexFullModel: ServerProviderModel = {
  slug: "gpt-5.4",
  name: "GPT-5.4",
  isCustom: false,
  isDefault: true,
  capabilities: createModelCapabilities({
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High" },
        ],
      },
      {
        id: "fastMode",
        label: "Fast",
        type: "boolean",
        currentValue: false,
      },
    ],
  }),
};

const codexLimitedCapsModel: ServerProviderModel = {
  slug: "gpt-5.4",
  name: "GPT-5.4",
  isCustom: false,
  isDefault: true,
  capabilities: createModelCapabilities({
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
    ],
  }),
};

const antigravityGeminiModel: ServerProviderModel = {
  slug: "gemini-4-neon",
  name: "Gemini 4 Neon",
  isCustom: false,
  isDefault: true,
  capabilities: createModelCapabilities({ optionDescriptors: [] }),
};

const antigravityClaudeModel: ServerProviderModel = {
  slug: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  isCustom: false,
  capabilities: createModelCapabilities({ optionDescriptors: [] }),
};

function makeProvider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex Personal",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT Plus" },
    checkedAt: CHECKED_AT,
    models: [codexFullModel],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function settingsFor(providers: readonly ServerProvider[]): UnifiedSettings {
  const providerInstances: Record<
    ProviderInstanceId,
    UnifiedSettings["providerInstances"][ProviderInstanceId]
  > = { ...DEFAULT_UNIFIED_SETTINGS.providerInstances };
  for (const provider of providers) {
    providerInstances[provider.instanceId] = {
      driver: provider.driver,
      enabled: provider.enabled,
      config: {},
    };
  }
  return {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances,
  };
}

function resolveState(
  providers: readonly ServerProvider[],
  overrides: Partial<Parameters<typeof resolveAccountSwitcherState>[0]> & {
    readonly settings?: UnifiedSettings;
    readonly projectId?: ProjectId | null;
  } = {},
) {
  const settings = overrides.settings ?? settingsFor(providers);
  const entries = providerInstanceEntriesFor(providers, settings, overrides.projectId ?? null);
  const selectedInstanceId = overrides.selectedInstanceId ?? providers[0]!.instanceId;
  const selectedModel = overrides.selectedModel ?? "gpt-5.4";
  return resolveAccountSwitcherState({
    providerInstanceEntries: entries,
    selectedInstanceId,
    selectedModel,
    currentModelOptions: undefined,
    settings,
    multipleModelSelections: null,
    lockedProvider: null,
    lockedContinuationGroupKey: null,
    hasStartedSession: false,
    supportsProviderSwitchingViaHandoff: true,
    currentModelSelection: createModelSelection(selectedInstanceId, selectedModel),
    currentProviderInstanceId: selectedInstanceId,
    canOperateThread: true,
    hasActiveRun: false,
    hasQueuedRuns: false,
    isEditingQueuedMessage: false,
    isSendBusy: false,
    hasPendingRequests: false,
    now: NOW,
    ...overrides,
  });
}

describe("resolveAccountSwitcherState", () => {
  it("shows only for Codex or Antigravity when multiple enabled same-driver instances exist in the environment", () => {
    const codexA = makeProvider({
      instanceId: ProviderInstanceId.make("codex"),
      displayName: "Personal",
    });
    const codexB = makeProvider({
      instanceId: ProviderInstanceId.make("codex-work"),
      displayName: "Work",
    });
    const claudeA = makeProvider({
      instanceId: ProviderInstanceId.make("claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude A",
    });
    const claudeB = makeProvider({
      instanceId: ProviderInstanceId.make("claude-work"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude B",
    });

    expect(resolveState([codexA]).visible).toBe(false);
    expect(
      resolveState([codexA, claudeA, claudeB], { selectedInstanceId: codexA.instanceId }).visible,
    ).toBe(false);
    expect(
      resolveState([claudeA, claudeB], { selectedInstanceId: claudeA.instanceId }).visible,
    ).toBe(false);
    expect(resolveState([codexA, codexB]).visible).toBe(true);
    expect(
      resolveState([codexA, codexB], {
        multipleModelSelections: [
          createModelSelection(codexA.instanceId, "gpt-5.4"),
          createModelSelection(codexB.instanceId, "gpt-5.4"),
        ],
      }).visible,
    ).toBe(false);

    // Project permission disabling the second Codex instance hides the switcher.
    const projectId = ProjectId.make("proj-1");
    const restrictedSettings: UnifiedSettings = {
      ...settingsFor([codexA, codexB]),
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: {
            [codexB.instanceId]: { enabled: false },
          },
        },
      },
    };
    expect(
      resolveState([codexA, codexB], { settings: restrictedSettings, projectId }).visible,
    ).toBe(false);
  });

  it("reports model-specific remaining quota without fabricating percentages when unknown or expired", () => {
    const agA = makeProvider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "AG Personal",
      models: [antigravityGeminiModel, antigravityClaudeModel],
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini 5h",
            usedPercent: 20,
            resetsAt: FUTURE_RESET,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "3p 5h",
            usedPercent: 90,
            resetsAt: FUTURE_RESET,
          },
        ],
      },
    });
    const agB = makeProvider({
      instanceId: ProviderInstanceId.make("antigravity-work"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "AG Work",
      models: [antigravityGeminiModel, antigravityClaudeModel],
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini 5h",
            usedPercent: 100,
            resetsAt: PAST_RESET,
          },
        ],
      },
    });

    const geminiState = resolveState([agA, agB], {
      selectedInstanceId: agA.instanceId,
      selectedModel: "gemini-4-neon",
    });
    expect(geminiState.visible).toBe(true);
    expect(geminiState.activeAccount?.quota.limitingRemainingPercent).toBe(80);
    // Expired window must not fabricate a quota percentage.
    expect(geminiState.accounts[1]?.quota.limitingRemainingPercent).toBeNull();
    expect(geminiState.accounts[1]?.quota.windows).toEqual([]);

    const claudeState = resolveState([agA, agB], {
      selectedInstanceId: agA.instanceId,
      selectedModel: "claude-opus-5-5",
    });
    expect(claudeState.activeAccount?.quota.limitingRemainingPercent).toBe(10);
    expect(claudeState.activeAccount?.quota.windows.map((w) => w.id)).toEqual(["3p-5h"]);
    expect(resolveAccountQuota(makeProvider({ usageLimits: undefined }), "gpt-5.4", NOW)).toEqual({
      windows: [],
      limitingWindow: null,
      limitingRemainingPercent: null,
      isExhausted: false,
    });
  });

  it("preserves the same model and compatible options while dropping unsupported options", () => {
    const codexA = makeProvider({
      instanceId: ProviderInstanceId.make("codex"),
      displayName: "Personal",
      models: [codexFullModel],
    });
    const codexB = makeProvider({
      instanceId: ProviderInstanceId.make("codex-work"),
      displayName: "Work",
      models: [codexLimitedCapsModel],
    });

    const compatibleState = resolveState([codexA, codexB], {
      currentModelOptions: [
        { id: "effort", value: "high" },
        { id: "fastMode", value: true },
      ],
    });
    const targetCandidate = compatibleState.accounts[1]!;
    expect(targetCandidate.switchability).toEqual({
      kind: "switchable",
      modelSelection: createModelSelection(codexB.instanceId, "gpt-5.4", [
        { id: "effort", value: "high" },
      ]),
      targetModelName: "GPT-5.4",
      droppedOptions: true,
    });

    // Incompatible select value (`xhigh` not supported by target) is dropped instead of forced.
    const targetEntry = providerInstanceEntriesFor([codexB], DEFAULT_UNIFIED_SETTINGS, null)[0]!;
    expect(
      resolveCompatibleModelOptions({
        targetEntry,
        targetModelSlug: "gpt-5.4",
        currentOptions: [{ id: "effort", value: "xhigh" }],
      }),
    ).toEqual({ options: undefined, droppedCount: 1 });
  });

  it("marks accounts that do not support the current model as unsupported_model with guidance reason", () => {
    const codexA = makeProvider({
      instanceId: ProviderInstanceId.make("codex"),
      displayName: "Personal",
      models: [codexFullModel],
    });
    const codexB = makeProvider({
      instanceId: ProviderInstanceId.make("codex-basic"),
      displayName: "Basic",
      models: [{ slug: "gpt-5.2", name: "GPT-5.2", isCustom: false, capabilities: null }],
    });

    const state = resolveState([codexA, codexB]);
    expect(state.accounts[1]?.switchability).toEqual({
      kind: "unsupported_model",
      reason: "GPT-5.4 is not available on this account.",
    });
    expect(state.availableBannerTargets).toEqual([]);
  });

  it("respects availability, auth, session locks, and blocks during active, queued, or pending work", () => {
    const codexA = makeProvider({
      instanceId: ProviderInstanceId.make("codex"),
      displayName: "Personal",
      continuation: { groupKey: "group-a" },
    });
    const codexSignedOut = makeProvider({
      instanceId: ProviderInstanceId.make("codex-out"),
      displayName: "Signed Out",
      status: "warning",
      auth: { status: "unauthenticated" },
    });
    const codexUnavailable = makeProvider({
      instanceId: ProviderInstanceId.make("codex-down"),
      displayName: "Down",
      availability: "unavailable",
      unavailableReason: "Binary missing",
    });
    const codexReady = makeProvider({
      instanceId: ProviderInstanceId.make("codex-work"),
      displayName: "Work",
      continuation: { groupKey: "group-b" },
    });

    const normal = resolveState([codexA, codexSignedOut, codexUnavailable, codexReady]);
    expect(normal.accounts[1]?.switchability).toEqual({
      kind: "disabled",
      reason: "Sign in required.",
    });
    expect(normal.accounts[2]?.switchability).toEqual({
      kind: "disabled",
      reason: "Binary missing",
    });
    expect(normal.accounts[3]?.switchability.kind).toBe("switchable");

    // Session lock when handoff is unsupported blocks switching on started thread.
    const locked = resolveState([codexA, codexReady], {
      hasStartedSession: true,
      supportsProviderSwitchingViaHandoff: false,
      lockedProvider: ProviderDriverKind.make("codex"),
      lockedContinuationGroupKey: "group-a",
    });
    expect(locked.accounts[1]?.switchability.kind).toBe("disabled");
    expect(locked.availableBannerTargets).toEqual([]);

    // Active run, queued runs, editing queued message, send busy, pending requests, or no permission block all switching.
    for (const block of [
      { hasActiveRun: true },
      { hasQueuedRuns: true },
      { isEditingQueuedMessage: true },
      { isSendBusy: true },
      { hasPendingRequests: true },
      { canOperateThread: false },
    ] as const) {
      const blocked = resolveState([codexA, codexReady], block);
      expect(blocked.sessionBlockReason).not.toBeNull();
      expect(blocked.accounts[1]?.switchability.kind).toBe("disabled");
      expect(blocked.availableBannerTargets).toEqual([]);
    }
  });

  it("filters exhausted accounts out of banner targets and sorts by remaining quota", () => {
    const exhausted = makeProvider({
      instanceId: ProviderInstanceId.make("codex"),
      displayName: "Current",
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: FUTURE_RESET,
          },
        ],
      },
    });
    const alsoExhausted = makeProvider({
      instanceId: ProviderInstanceId.make("codex-empty"),
      displayName: "Empty",
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: FUTURE_RESET,
          },
        ],
      },
    });
    const lowQuota = makeProvider({
      instanceId: ProviderInstanceId.make("codex-low"),
      displayName: "Low",
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 75,
            resetsAt: FUTURE_RESET,
          },
        ],
      },
    });
    const highQuota = makeProvider({
      instanceId: ProviderInstanceId.make("codex-high"),
      displayName: "High",
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 10,
            resetsAt: FUTURE_RESET,
          },
        ],
      },
    });
    const unknownQuota = makeProvider({
      instanceId: ProviderInstanceId.make("codex-api"),
      displayName: "API Key",
      auth: { status: "authenticated", type: "apiKey", label: "OpenAI API Key" },
      usageLimits: { checkedAt: CHECKED_AT, windows: [], unavailable: { reason: "unsupported" } },
    });
    const subscriptionUnknownQuota = makeProvider({
      instanceId: ProviderInstanceId.make("codex-sub-unknown"),
      displayName: "Sub Unknown",
      auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT Plus" },
    });

    const state = resolveState([
      exhausted,
      alsoExhausted,
      unknownQuota,
      subscriptionUnknownQuota,
      lowQuota,
      highQuota,
    ]);
    expect(state.availableBannerTargets.map((target) => target.entry.instanceId)).toEqual([
      highQuota.instanceId,
      lowQuota.instanceId,
      subscriptionUnknownQuota.instanceId,
      unknownQuota.instanceId,
    ]);
    expect(isPotentiallyMeteredAccount(unknownQuota)).toBe(true);
    expect(isPotentiallyMeteredAccount(highQuota)).toBe(false);
    expect(
      isPotentiallyMeteredAccount(
        makeProvider({
          auth: { status: "authenticated", type: "amazonBedrock", label: "Amazon Bedrock" },
        }),
      ),
    ).toBe(true);
    expect(
      isPotentiallyMeteredAccount(
        makeProvider({
          driver: ProviderDriverKind.make("antigravity"),
          auth: {
            status: "authenticated",
            type: "agent-platform",
            label: "Agent Platform (Vertex AI)",
          },
        }),
      ),
    ).toBe(true);
    expect(
      nextAccountQuotaResetMs(
        providerInstanceEntriesFor([exhausted, lowQuota], DEFAULT_UNIFIED_SETTINGS, null),
        NOW,
      ),
    ).toBe(Date.parse(FUTURE_RESET));
  });
});
