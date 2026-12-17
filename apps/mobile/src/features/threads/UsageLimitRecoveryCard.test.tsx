import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type EnvironmentId,
  type ModelCapabilities,
  type ModelSelection,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import * as Clipboard from "expo-clipboard";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ConfirmDialogRequest } from "../../components/ui/Dialog.types";

type ButtonProps = { label: string; disabled?: boolean; onPress: () => void };

const mockConfirm = vi.fn<(request: ConfirmDialogRequest) => void>();
const mockUpdateMetadata = vi.fn();

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
  Pressable: ({ children, disabled, onPress }: ButtonProps & { children: ReactNode }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, disabled, onPress }: ButtonProps) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: vi.fn(),
  confirm: (request: ConfirmDialogRequest) => mockConfirm(request),
}));
vi.mock("../../state/threads", () => ({ threadEnvironment: { updateMetadata: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mockUpdateMetadata }));

import { UsageLimitRecoveryCard } from "./UsageLimitRecoveryCard";

const DAY_MS = 24 * 60 * 60 * 1000;

function failedThread(
  resetAt: string | null,
  lastErrorCode?: string,
  lastErrorClass = "usage_limit",
): EnvironmentThreadShell {
  return {
    id: "thread-1",
    updatedAt: new Date(0).toISOString(),
    snoozedUntil: null,
    latestRun: { runId: "run-1", completedAt: new Date(0).toISOString() },
    limitRecovery: null,
    runtime: { status: "failed", lastErrorClass, lastErrorCode, usageLimitResetAt: resetAt },
  } as unknown as EnvironmentThreadShell;
}

function makeCodexProvider(
  instanceId: string,
  displayName: string,
  extra?: Partial<ServerProvider>,
): ServerProvider {
  const caps = {
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        options: [
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
    ],
  } as unknown as ModelCapabilities;
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT Plus Subscription" },
    checkedAt: new Date(0).toISOString(),
    models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: caps }],
    slashCommands: [],
    skills: [],
    ...extra,
  } as unknown as ServerProvider;
}

function makeServerConfig(providers: readonly ServerProvider[]): ServerConfig {
  return {
    providers,
    settings: {
      providerInstances: Object.fromEntries(
        providers.map((provider) => [
          provider.instanceId,
          { driver: provider.driver, enabled: provider.enabled, displayName: provider.displayName },
        ]),
      ),
      projectSettingsOverrides: {},
      providerModelPreferences: {},
    },
  } as unknown as ServerConfig;
}

describe("UsageLimitRecoveryCard", () => {
  beforeEach(() => {
    mockConfirm.mockReset();
    mockUpdateMetadata.mockReset();
  });
  // Older servers report ChatGPT sharing limits as provider errors and may store a reset.
  it.each([
    [CHATGPT_USAGE_LIMIT_CODE, "usage_limit", null, ["Manage usage"]],
    [CHATGPT_WORKSPACE_USAGE_LIMIT_CODE, "usage_limit", null, ["Copy request for admin"]],
    [CHATGPT_USAGE_LIMIT_CODE, "provider_error", null, ["Manage usage"]],
    [
      CHATGPT_USAGE_LIMIT_CODE,
      "usage_limit",
      new Date(DAY_MS).toISOString(),
      ["Manage usage", "Resume at reset", "Snooze until reset"],
    ],
  ])("shows one ChatGPT notice for %s (%s, reset %s)", (code, errorClass, resetAt, actions) => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ now: 0 });
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    act(() =>
      root.render(
        <UsageLimitRecoveryCard
          thread={failedThread(resetAt, code, errorClass)}
          environmentId={"env-1" as EnvironmentId}
        />,
      ),
    );
    expect(container.textContent).toContain("ChatGPT usage limit reached");
    expect(container.textContent).not.toContain("did not report a reset time");
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual(
      actions,
    );
  });

  it("drops a failed copy's error once a retry copies the request", async () => {
    vi.mocked(Clipboard.setStringAsync)
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce(true);
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    act(() =>
      root.render(
        <UsageLimitRecoveryCard
          thread={failedThread(null, CHATGPT_WORKSPACE_USAGE_LIMIT_CODE)}
          environmentId={"env-1" as EnvironmentId}
        />,
      ),
    );
    const copy = () => container.querySelector("button")!.click();
    await act(async () => copy());
    expect(container.textContent).toContain("Could not copy the request");
    await act(async () => copy());
    expect(container.textContent).toContain("Request copied");
    expect(container.textContent).not.toContain("Could not copy the request");
  });

  it("ignores a second copy while the first is still in flight", async () => {
    const first = Promise.withResolvers<boolean>();
    vi.mocked(Clipboard.setStringAsync).mockReset().mockReturnValueOnce(first.promise);
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    act(() =>
      root.render(
        <UsageLimitRecoveryCard
          thread={failedThread(null, CHATGPT_WORKSPACE_USAGE_LIMIT_CODE)}
          environmentId={"env-1" as EnvironmentId}
        />,
      ),
    );
    const copy = () => container.querySelector("button")!.click();
    act(() => copy());
    act(() => copy());
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve(true));
    expect(container.textContent).toContain("Request copied");
  });

  it("disables Snooze once a reset more than 24.8 days away passes", () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ now: 0 });
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    act(() =>
      root.render(
        <UsageLimitRecoveryCard
          thread={failedThread(new Date(30 * DAY_MS).toISOString())}
          environmentId={"env-1" as EnvironmentId}
        />,
      ),
    );
    const snooze = () =>
      [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Snooze until reset",
      );
    expect(snooze()?.disabled).toBe(false);
    expect(container.textContent).toContain("Usage limit reached. Resets ");
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Resume at reset",
      "Snooze until reset",
    ]);

    act(() => vi.advanceTimersByTime(30 * DAY_MS));

    expect(snooze()?.disabled).toBe(true);
    expect(container.textContent).toContain("Usage limit reached. Reset ");
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Resume now",
      "Snooze until reset",
    ]);
  });

  it("confirms and switches to a sibling Codex account on limit failure without auto-resuming", () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ now: 0 });
    const onSwitchAccount = vi.fn<(selection: ModelSelection) => void>();
    const personal = makeCodexProvider("codex", "Codex Personal", {
      continuation: { groupKey: "g1" },
    });
    const apiAccount = makeCodexProvider("codex_api", "Codex API", {
      continuation: { groupKey: "g2" },
      auth: { status: "authenticated", type: "apiKey", label: "OpenAI API Key" },
    });
    const thread = {
      ...failedThread(new Date(DAY_MS).toISOString()),
      projectId: ProjectId.make("proj-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      },
    } as unknown as EnvironmentThreadShell;

    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    act(() =>
      root.render(
        <UsageLimitRecoveryCard
          thread={thread}
          environmentId={"env-1" as EnvironmentId}
          serverConfig={makeServerConfig([personal, apiAccount])}
          canOperateThread
          canSwitchProvider
          activeThreadBusy
          queueCount={1}
          onSwitchAccount={onSwitchAccount}
        />,
      ),
    );

    const switchButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Switch account",
    );
    expect(switchButton).toBeDefined();

    // Clicking opens confirmation; nothing switches before user confirms.
    act(() => switchButton!.click());
    expect(onSwitchAccount).not.toHaveBeenCalled();
    expect(mockConfirm).toHaveBeenCalledTimes(1);
    const request = mockConfirm.mock.calls[0]![0];
    expect(request.title).toBe("Switch to Codex API?");
    expect(request.message).toContain("hands off conversation context across accounts");
    expect(request.message).toContain("pay-as-you-go billing (OpenAI API Key)");
    expect(request.message).toContain("Running and queued work will continue without interruption");
    expect(request.message).toContain("Nothing will be resent automatically");

    // Confirming switches account preserving model and compatible options, without auto-resume.
    act(() => request.onConfirm());
    expect(onSwitchAccount).toHaveBeenCalledWith({
      instanceId: ProviderInstanceId.make("codex_api"),
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    expect(mockUpdateMetadata).not.toHaveBeenCalled();
  });

  it("opens an inline account list when multiple alternative accounts exist and hides switch when locked or unauthorized", () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ now: 0 });
    const onSwitchAccount = vi.fn<(selection: ModelSelection) => void>();
    const personal = makeCodexProvider("codex", "Personal", { continuation: { groupKey: "g1" } });
    const work = makeCodexProvider("codex_work", "Work", {
      continuation: { groupKey: "g2" },
      usageLimits: {
        checkedAt: new Date(0).toISOString(),
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5h",
            usedPercent: 10,
            resetsAt: new Date(DAY_MS).toISOString(),
          },
        ],
      },
    });
    const backup = makeCodexProvider("codex_api", "Backup API", {
      continuation: { groupKey: "g3" },
      auth: { status: "authenticated", type: "apiKey", label: "OpenAI API Key" },
    });
    const config = makeServerConfig([personal, work, backup]);
    const thread = {
      ...failedThread(new Date(DAY_MS).toISOString()),
      projectId: ProjectId.make("proj-1"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    } as unknown as EnvironmentThreadShell;

    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    // Locked thread cannot switch across continuation groups.
    act(() =>
      root.render(
        <UsageLimitRecoveryCard
          thread={thread}
          environmentId={"env-1" as EnvironmentId}
          serverConfig={config}
          canOperateThread
          canSwitchProvider={false}
          onSwitchAccount={onSwitchAccount}
        />,
      ),
    );
    expect(container.textContent).not.toContain("Switch account");

    // Unlocked thread with 2+ targets expands inline account list with quotas and metered badge.
    act(() =>
      root.render(
        <UsageLimitRecoveryCard
          thread={thread}
          environmentId={"env-1" as EnvironmentId}
          serverConfig={config}
          canOperateThread
          canSwitchProvider
          onSwitchAccount={onSwitchAccount}
        />,
      ),
    );
    const switchButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Switch account",
    );
    act(() => switchButton!.click());
    expect(container.textContent).toContain("Work");
    expect(container.textContent).toContain("5h 90% left");
    expect(container.textContent).toContain("Backup API");
    expect(container.textContent).toContain("Pay-as-you-go");
    expect(mockConfirm).not.toHaveBeenCalled();

    const workButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Work"),
    );
    act(() => workButton!.click());
    expect(mockConfirm).toHaveBeenCalledTimes(1);
    expect(mockConfirm.mock.calls[0]![0].title).toBe("Switch to Work?");
  });
});
