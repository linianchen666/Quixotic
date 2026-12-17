import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ANTIGRAVITY_DRIVER_KIND,
  CODEX_DRIVER_KIND,
  resolveAccountBilling,
  resolveAccountCapabilities,
  resolveAccountStatus,
  selectAccountUsageWindows,
} from "./ProviderAccountsSection.logic";

const NOW = Date.parse("2026-07-24T12:00:00.000Z");

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: CODEX_DRIVER_KIND,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-24T12:00:00.000Z",
    models: [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("resolveAccountBilling", () => {
  it("distinguishes Antigravity subscription plans from Vertex AI and API key billing", () => {
    expect(
      resolveAccountBilling({
        driver: ANTIGRAVITY_DRIVER_KIND,
        config: { authMethod: "oauth-personal" },
        liveProvider: undefined,
      }),
    ).toEqual({ label: "Google subscription", kind: "subscription" });

    expect(
      resolveAccountBilling({
        driver: ANTIGRAVITY_DRIVER_KIND,
        config: { authMethod: "oauth-business" },
        liveProvider: undefined,
      }),
    ).toEqual({ label: "Gemini Enterprise · Subscription", kind: "subscription" });

    expect(
      resolveAccountBilling({
        driver: ANTIGRAVITY_DRIVER_KIND,
        config: { authMethod: "agent-platform" },
        liveProvider: undefined,
      }),
    ).toEqual({ label: "Vertex AI · Pay-per-use", kind: "pay-per-use" });

    expect(
      resolveAccountBilling({
        driver: ANTIGRAVITY_DRIVER_KIND,
        config: { authMethod: "gemini-api-key" },
        liveProvider: undefined,
      }),
    ).toEqual({ label: "Gemini API key · Pay-per-use", kind: "pay-per-use" });

    expect(
      resolveAccountBilling({
        driver: ANTIGRAVITY_DRIVER_KIND,
        config: undefined,
        liveProvider: makeProvider({
          instanceId: ProviderInstanceId.make("antigravity"),
          driver: ANTIGRAVITY_DRIVER_KIND,
          auth: { status: "authenticated", type: "agent-platform", label: "Agent Platform" },
        }),
      }),
    ).toEqual({ label: "Vertex AI · Pay-per-use", kind: "pay-per-use" });
  });

  it("classifies Codex subscription and pay-per-use billing without fabricating unknown plans", () => {
    expect(
      resolveAccountBilling({
        driver: CODEX_DRIVER_KIND,
        config: { setupMode: "existing" },
        liveProvider: makeProvider({
          auth: {
            status: "authenticated",
            type: "chatgpt",
            label: "ChatGPT Pro 200 Subscription",
          },
        }),
      }),
    ).toEqual({ label: "ChatGPT Pro 200 Subscription", kind: "subscription" });

    expect(
      resolveAccountBilling({
        driver: CODEX_DRIVER_KIND,
        config: { setupMode: "managed" },
        liveProvider: makeProvider({ auth: { status: "unauthenticated" } }),
      }),
    ).toEqual({ label: "ChatGPT subscription", kind: "subscription" });

    expect(
      resolveAccountBilling({
        driver: CODEX_DRIVER_KIND,
        config: { setupMode: "existing" },
        liveProvider: makeProvider({
          auth: { status: "authenticated", type: "apiKey", label: "OpenAI API Key" },
        }),
      }),
    ).toEqual({ label: "OpenAI API key · Pay-per-use", kind: "pay-per-use" });

    expect(
      resolveAccountBilling({
        driver: CODEX_DRIVER_KIND,
        config: { setupMode: "existing" },
        liveProvider: makeProvider({
          auth: { status: "authenticated", type: "customEndpoint" },
        }),
      }),
    ).toEqual({ label: "Custom API endpoint", kind: "custom" });

    expect(
      resolveAccountBilling({
        driver: CODEX_DRIVER_KIND,
        config: { setupMode: "existing" },
        liveProvider: makeProvider({ auth: { status: "unknown" } }),
      }),
    ).toBeNull();
  });
});

describe("selectAccountUsageWindows", () => {
  it("keeps non-expired windows sorted by kind and drops expired or unavailable limits", () => {
    const provider = makeProvider({
      usageLimits: {
        checkedAt: "2026-07-24T12:00:00.000Z",
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 30,
            resetsAt: "2026-07-28T12:00:00.000Z",
          },
          {
            id: "expired",
            kind: "session",
            label: "Expired",
            usedPercent: 80,
            resetsAt: "2026-07-24T11:59:00.000Z",
          },
          {
            id: "session",
            kind: "session",
            label: "5-hour",
            usedPercent: 25,
          },
        ],
      },
    });

    expect(selectAccountUsageWindows(provider, NOW).map((window) => window.id)).toEqual([
      "session",
      "weekly",
    ]);

    expect(
      selectAccountUsageWindows(
        makeProvider({
          usageLimits: {
            checkedAt: "2026-07-24T12:00:00.000Z",
            windows: [{ id: "session", kind: "session", label: "5-hour", usedPercent: 50 }],
            unavailable: { reason: "unsupported" },
          },
        }),
        NOW,
      ),
    ).toEqual([]);

    expect(selectAccountUsageWindows(makeProvider({ enabled: false }), NOW)).toEqual([]);
  });
});

describe("resolveAccountStatus", () => {
  it("marks unauthenticated and unchecked Antigravity accounts as needing sign-in and uses Connect for Vertex", () => {
    const vertex = resolveAccountStatus({
      driver: ANTIGRAVITY_DRIVER_KIND,
      config: { authMethod: "agent-platform" },
      enabled: true,
      liveProvider: makeProvider({
        instanceId: ProviderInstanceId.make("antigravity_vertex"),
        driver: ANTIGRAVITY_DRIVER_KIND,
        status: "error",
        auth: { status: "unauthenticated", type: "agent-platform" },
      }),
    });
    expect(vertex.usesCredentials).toBe(true);
    expect(vertex.needsSignIn).toBe(true);
    expect(vertex.label).toBe("Not connected");

    const unchecked = resolveAccountStatus({
      driver: ANTIGRAVITY_DRIVER_KIND,
      config: { authMethod: "oauth-personal" },
      enabled: true,
      liveProvider: makeProvider({
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: ANTIGRAVITY_DRIVER_KIND,
        status: "warning",
        auth: { status: "unknown", type: "oauth-personal" },
      }),
    });
    expect(unchecked.statusKey).toBe("neutral");
    expect(unchecked.needsSignIn).toBe(true);
    expect(unchecked.isSignedIn).toBe(false);
  });
});

describe("resolveAccountCapabilities", () => {
  it("enforces read-only mode, allowed drivers, locked provider fields, and locked default model", () => {
    const policy: ManagedPolicySummary = {
      organization: "Acme Corp",
      lockedSettings: ["defaultModelSelection"],
      limits: {
        providers: {
          allowedDrivers: [ProviderDriverKind.make("codex")],
          lockedInstanceFields: {
            [CODEX_DRIVER_KIND]: ["config.setupMode"],
          },
        },
      },
    };

    const editableWithPolicy = resolveAccountCapabilities({
      readOnly: false,
      managedPolicy: policy,
    });
    expect(editableWithPolicy.canAddCodex).toBe(true);
    expect(editableWithPolicy.canAddAntigravity).toBe(false);
    expect(editableWithPolicy.antigravityDisallowedReason).toContain("Acme Corp");
    expect(editableWithPolicy.codexSetupModeLocked).toBe(true);
    expect(editableWithPolicy.defaultModelLocked).toBe(true);
    expect(editableWithPolicy.defaultModelLockReason).toBe("Managed by Acme Corp.");

    const readOnlyCaps = resolveAccountCapabilities({
      readOnly: true,
      managedPolicy: undefined,
    });
    expect(readOnlyCaps.canAddCodex).toBe(false);
    expect(readOnlyCaps.canAddAntigravity).toBe(false);
  });
});
