import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelCapabilities,
  type ModelSelection,
  type ServerConfig,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildAccountSwitchConfirmation,
  buildSwitchedAccountModelSelection,
  formatAccountQuotaSummary,
  isMeteredBillingProvider,
  resolveAccountUsageWindows,
  resolveSessionAccountSwitchState,
} from "./providerAccountSwitching";

const NOW = Date.parse("2026-12-17T05:00:00.000Z");
const FUTURE = "2026-12-17T08:00:00.000Z";
const PAST = "2026-12-17T04:00:00.000Z";

function makeCaps(options: {
  readonly efforts?: readonly string[];
  readonly fastMode?: boolean;
}): ModelCapabilities {
  const descriptors: Array<NonNullable<ModelCapabilities["optionDescriptors"]>[number]> = [];
  if (options.efforts) {
    descriptors.push({
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: options.efforts.map((id, index) => ({
        id,
        label: id,
        ...(index === 0 ? { isDefault: true } : {}),
      })),
    });
  }
  if (options.fastMode) {
    descriptors.push({
      id: "fastMode",
      label: "Fast",
      type: "boolean",
      currentValue: false,
    });
  }
  return {
    optionDescriptors: descriptors,
  } as unknown as ModelCapabilities;
}

function makeProvider(
  overrides: Omit<Partial<ServerProvider>, "instanceId" | "driver"> & {
    readonly instanceId: string;
    readonly driver: string;
  },
): ServerProvider {
  return {
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT Plus Subscription" },
    checkedAt: "2026-12-17T04:55:00.000Z",
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        capabilities: makeCaps({ efforts: ["low", "medium", "high"], fastMode: true }),
      },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
    instanceId: ProviderInstanceId.make(overrides.instanceId),
    driver: ProviderDriverKind.make(overrides.driver),
  } as unknown as ServerProvider;
}

function makeConfig(
  providers: readonly ServerProvider[],
  extra?: Partial<ServerConfig>,
): ServerConfig {
  const providerInstances = Object.fromEntries(
    providers.map((provider) => [
      provider.instanceId,
      { driver: provider.driver, enabled: provider.enabled, displayName: provider.displayName },
    ]),
  );
  return {
    providers,
    settings: {
      providerInstances,
      projectSettingsOverrides: {},
      providerModelPreferences: {},
    },
    ...extra,
  } as unknown as ServerConfig;
}

function makeWindow(
  overrides: Partial<ServerProviderUsageWindow> & { readonly id: string; readonly label: string },
): ServerProviderUsageWindow {
  return {
    kind: "session",
    usedPercent: 20,
    resetsAt: FUTURE,
    ...overrides,
  };
}

describe("providerAccountSwitching", () => {
  it("preserves the same model and only compatible options across accounts", () => {
    const target = makeProvider({
      instanceId: "codex_chatgpt",
      driver: "codex",
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: makeCaps({ efforts: ["low", "medium", "high"], fastMode: false }),
        },
      ],
    });
    const currentSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ],
    };

    expect(
      buildSwitchedAccountModelSelection({ currentSelection, targetProvider: target }),
    ).toEqual({
      instanceId: ProviderInstanceId.make("codex_chatgpt"),
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
  });

  it("drops incompatible select option values and returns null when model is unsupported", () => {
    const target = makeProvider({
      instanceId: "codex_limited",
      driver: "codex",
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: makeCaps({ efforts: ["low", "medium"] }),
        },
      ],
    });
    expect(
      buildSwitchedAccountModelSelection({
        currentSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        },
        targetProvider: target,
      }),
    ).toEqual({
      instanceId: ProviderInstanceId.make("codex_limited"),
      model: "gpt-5.4",
    });

    expect(
      buildSwitchedAccountModelSelection({
        currentSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-codex",
        },
        targetProvider: target,
      }),
    ).toBeNull();
  });

  it("only offers quick-switch when the same environment and same driver have multiple eligible instances", () => {
    const singleCodex = makeProvider({ instanceId: "codex", driver: "codex" });
    const claudeA = makeProvider({ instanceId: "claudeAgent", driver: "claudeAgent" });
    const claudeB = makeProvider({ instanceId: "claude_work", driver: "claudeAgent" });
    const config = makeConfig([singleCodex, claudeA, claudeB]);

    // Only one Codex instance in this environment.
    expect(
      resolveSessionAccountSwitchState({
        serverConfig: config,
        currentSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        projectId: null,
        canOperate: true,
        now: NOW,
        hasThreadHistory: true,
      }),
    ).toBeNull();

    // Multi-account quick-switch targets Codex and Antigravity.
    expect(
      resolveSessionAccountSwitchState({
        serverConfig: config,
        currentSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "gpt-5.4" },
        projectId: null,
        canOperate: true,
        now: NOW,
        hasThreadHistory: true,
      }),
    ).toBeNull();
  });

  it("respects project overrides, model locks, availability, auth, and operate scope", () => {
    const projectId = ProjectId.make("proj-1");
    const personal = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Personal",
      continuation: { groupKey: "ag-personal" },
      auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
      models: [
        { slug: "gemini-2.5-pro", name: "Gemini 2.5 Pro", isCustom: false, capabilities: null },
      ],
    });
    const work = makeProvider({
      instanceId: "antigravity_work",
      driver: "antigravity",
      displayName: "Work",
      continuation: { groupKey: "ag-work" },
      auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
      models: [
        { slug: "gemini-2.5-pro", name: "Gemini 2.5 Pro", isCustom: false, capabilities: null },
      ],
    });
    const unavailable = makeProvider({
      instanceId: "antigravity_down",
      driver: "antigravity",
      displayName: "Offline",
      availability: "unavailable",
      auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
      models: [
        { slug: "gemini-2.5-pro", name: "Gemini 2.5 Pro", isCustom: false, capabilities: null },
      ],
    });
    const signedOut = makeProvider({
      instanceId: "antigravity_out",
      driver: "antigravity",
      displayName: "Signed out",
      auth: { status: "unauthenticated" },
      models: [
        { slug: "gemini-2.5-pro", name: "Gemini 2.5 Pro", isCustom: false, capabilities: null },
      ],
    });
    const selection: ModelSelection = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-2.5-pro",
    };

    // Allowed when unlocked and project-enabled.
    const openState = resolveSessionAccountSwitchState({
      serverConfig: makeConfig([personal, work, unavailable, signedOut]),
      currentSelection: selection,
      projectId,
      canOperate: true,
      now: NOW,
      hasThreadHistory: true,
    });
    expect(openState?.switchableTargets.map((target) => target.provider.instanceId)).toEqual([
      ProviderInstanceId.make("antigravity_work"),
    ]);
    expect(openState?.switchableTargets[0]?.needsHandoff).toBe(true);

    // Blocked when locked across different continuation groups.
    expect(
      resolveSessionAccountSwitchState({
        serverConfig: makeConfig([personal, work]),
        currentSelection: selection,
        projectId,
        lockedProviderInstanceId: selection.instanceId,
        canOperate: true,
        now: NOW,
        hasThreadHistory: true,
      }),
    ).toBeNull();

    // Blocked when project disables the sibling account.
    const projectDisabledBase = makeConfig([personal, work]);
    expect(
      resolveSessionAccountSwitchState({
        serverConfig: {
          ...projectDisabledBase,
          settings: {
            ...projectDisabledBase.settings,
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [work.instanceId]: { enabled: false },
                },
              },
            },
          } as unknown as ServerConfig["settings"],
        },
        currentSelection: selection,
        projectId,
        canOperate: true,
        now: NOW,
        hasThreadHistory: true,
      }),
    ).toBeNull();

    // Blocked when session lacks operate permission.
    expect(
      resolveSessionAccountSwitchState({
        serverConfig: makeConfig([personal, work]),
        currentSelection: selection,
        projectId,
        canOperate: false,
        now: NOW,
        hasThreadHistory: true,
      }),
    ).toBeNull();
  });

  it("filters Antigravity usage windows by model bucket and skips expired windows", () => {
    const antigravity = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      usageLimits: {
        checkedAt: "2026-12-17T04:55:00.000Z",
        windows: [
          makeWindow({ id: "gemini-5h", label: "Gemini", usedPercent: 30, resetsAt: FUTURE }),
          makeWindow({ id: "3p-5h", label: "Claude/GPT", usedPercent: 80, resetsAt: FUTURE }),
          makeWindow({ id: "gemini-expired", label: "Old", usedPercent: 90, resetsAt: PAST }),
        ],
      },
    });

    expect(resolveAccountUsageWindows(antigravity, "gemini-2.5-pro", NOW).map((w) => w.id)).toEqual(
      ["gemini-5h"],
    );
    expect(
      resolveAccountUsageWindows(antigravity, "claude-sonnet-4", NOW).map((w) => w.id),
    ).toEqual(["3p-5h"]);
    expect(resolveAccountUsageWindows(antigravity, undefined, NOW).map((w) => w.id)).toEqual([
      "gemini-5h",
      "3p-5h",
    ]);
  });

  it("sorts healthy subscription accounts ahead of metered and exhausted accounts", () => {
    const current = makeProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Personal",
      usageLimits: {
        checkedAt: "2026-12-17T04:55:00.000Z",
        windows: [makeWindow({ id: "primary", label: "5h", usedPercent: 100 })],
      },
    });
    const exhausted = makeProvider({
      instanceId: "codex_exhausted",
      driver: "codex",
      displayName: "Backup",
      usageLimits: {
        checkedAt: "2026-12-17T04:55:00.000Z",
        windows: [makeWindow({ id: "primary", label: "5h", usedPercent: 100 })],
      },
    });
    const apiKey = makeProvider({
      instanceId: "codex_api",
      driver: "codex",
      displayName: "API Key",
      auth: { status: "authenticated", type: "apiKey", label: "OpenAI API Key" },
    });
    const healthy = makeProvider({
      instanceId: "codex_work",
      driver: "codex",
      displayName: "Work",
      usageLimits: {
        checkedAt: "2026-12-17T04:55:00.000Z",
        windows: [makeWindow({ id: "primary", label: "5h", usedPercent: 15 })],
      },
    });

    const state = resolveSessionAccountSwitchState({
      serverConfig: makeConfig([current, exhausted, apiKey, healthy]),
      currentSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      projectId: null,
      canOperate: true,
      now: NOW,
      hasThreadHistory: true,
    });

    expect(state?.switchableTargets.map((target) => target.provider.instanceId)).toEqual([
      ProviderInstanceId.make("codex_work"),
      ProviderInstanceId.make("codex_api"),
      ProviderInstanceId.make("codex_exhausted"),
    ]);
    expect(isMeteredBillingProvider(apiKey)).toBe(true);
    expect(isMeteredBillingProvider(healthy)).toBe(false);
    expect(formatAccountQuotaSummary({ provider: healthy, model: "gpt-5.4", now: NOW })).toContain(
      "5h 85% left",
    );
    expect(
      formatAccountQuotaSummary({ provider: exhausted, model: "gpt-5.4", now: NOW }),
    ).toContain("Limit reached");
  });

  it("detects metered Antigravity accounts from auth.type or instance settings", () => {
    const fromAuth = makeProvider({
      instanceId: "ag_key",
      driver: "antigravity",
      auth: { status: "authenticated", type: "gemini-api-key", label: "Gemini API key" },
    });
    const fromSettings = makeProvider({
      instanceId: "ag_vertex",
      driver: "antigravity",
      auth: { status: "unknown" },
    });
    const config = makeConfig([fromSettings], {
      settings: {
        providerInstances: {
          [fromSettings.instanceId]: {
            driver: ProviderDriverKind.make("antigravity"),
            config: { authMethod: "agent-platform" },
          },
        },
        projectSettingsOverrides: {},
        providerModelPreferences: {},
      } as unknown as ServerConfig["settings"],
    });

    expect(isMeteredBillingProvider(fromAuth)).toBe(true);
    expect(isMeteredBillingProvider(fromSettings, config)).toBe(true);
  });

  it("builds confirmation messaging with cross-account handoff, non-interruption, and billing risk", () => {
    const personal = makeProvider({
      instanceId: "codex",
      driver: "codex",
      displayName: "Personal",
    });
    const apiAccount = makeProvider({
      instanceId: "codex_api",
      driver: "codex",
      displayName: "Codex API",
      auth: { status: "authenticated", type: "apiKey", label: "OpenAI API Key" },
    });
    const state = resolveSessionAccountSwitchState({
      serverConfig: makeConfig([personal, apiAccount]),
      currentSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      projectId: null,
      canOperate: true,
      now: NOW,
      hasThreadHistory: true,
    });
    const target = state!.switchableTargets[0]!;
    const dialog = buildAccountSwitchConfirmation({
      fromName: state!.current.displayName,
      target,
      modelLabel: state!.modelLabel,
      activeThreadBusy: true,
      queueCount: 1,
      hasThreadHistory: true,
      now: NOW,
    });

    expect(dialog.title).toBe("Switch to Codex API?");
    expect(dialog.confirmText).toBe("Switch account");
    expect(dialog.message).toContain("hands off conversation context across accounts");
    expect(dialog.message).toContain("Running and queued work will continue without interruption");
    expect(dialog.message).toContain("Nothing will be resent automatically");
    expect(dialog.message).toContain("pay-as-you-go billing (OpenAI API Key)");
  });
});
