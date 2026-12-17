import "~/index.css";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelCapabilities, createModelSelection } from "@t3tools/shared/model";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { resolveAccountSwitcherState, type AccountSwitcherState } from "./accountSwitcher.logic";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import {
  AccountSwitchConfirmDialog,
  ComposerAccountSwitcher,
  type AccountSwitchDialogRequest,
} from "./ComposerAccountSwitcher";
import { resolveRuntimeModeOption } from "./runtimeModeConfig";

const NOW = Date.parse("2026-10-01T12:00:00.000Z");
const CHECKED_AT = "2026-10-01T11:55:00.000Z";
const FUTURE_RESET = "2026-10-01T16:00:00.000Z";

const gpt54Model: ServerProviderModel = {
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
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
    ],
  }),
};

const codexPersonal = ProviderInstanceId.make("codex");
const codexWork = ProviderInstanceId.make("codex-work");
const codexApi = ProviderInstanceId.make("codex-api");
const codexLimited = ProviderInstanceId.make("codex-limited");

function buildSettings(providers: readonly ServerProvider[]): UnifiedSettings {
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
  return { ...DEFAULT_UNIFIED_SETTINGS, providerInstances };
}

function makeCodexProvider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: codexPersonal,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Personal",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT Plus" },
    checkedAt: CHECKED_AT,
    models: [gpt54Model],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function buildState(
  providers: readonly ServerProvider[],
  selectedInstanceId = codexPersonal,
): AccountSwitcherState {
  const settings = buildSettings(providers);
  return resolveAccountSwitcherState({
    providerInstanceEntries: providerInstanceEntriesFor(providers, settings, null),
    selectedInstanceId,
    selectedModel: "gpt-5.4",
    currentModelOptions: [{ id: "effort", value: "high" }],
    settings,
    multipleModelSelections: null,
    lockedProvider: null,
    lockedContinuationGroupKey: null,
    hasStartedSession: true,
    supportsProviderSwitchingViaHandoff: true,
    currentModelSelection: createModelSelection(selectedInstanceId, "gpt-5.4", [
      { id: "effort", value: "high" },
    ]),
    currentProviderInstanceId: selectedInstanceId,
    canOperateThread: true,
    hasActiveRun: false,
    hasQueuedRuns: false,
    isEditingQueuedMessage: false,
    isSendBusy: false,
    hasPendingRequests: false,
    now: NOW,
  });
}

function SwitcherHarness(props: {
  readonly state: AccountSwitcherState;
  readonly onConfirm: (selection: ModelSelection) => Promise<boolean>;
  readonly onOpenModelPicker: () => void;
  readonly initialRequest?: AccountSwitchDialogRequest | null;
}) {
  const [request, setRequest] = useState<AccountSwitchDialogRequest | null>(
    props.initialRequest ?? null,
  );
  return (
    <>
      <ComposerAccountSwitcher
        state={props.state}
        onRequestSwitch={(instanceId) =>
          setRequest({ candidateInstanceIds: [instanceId], initialInstanceId: instanceId })
        }
        onOpenModelPicker={props.onOpenModelPicker}
      />
      <AccountSwitchConfirmDialog
        request={request}
        state={props.state}
        threadStarted
        onClose={() => setRequest(null)}
        onConfirm={props.onConfirm}
      />
    </>
  );
}

it("shows display name and remaining quota without fabricating unknown percentages, confirms handoff + pay-as-you-go warning, and guides unsupported models to the model picker", async () => {
  const providers = [
    makeCodexProvider({
      instanceId: codexPersonal,
      displayName: "Personal",
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 60,
            resetsAt: FUTURE_RESET,
          },
        ],
      },
    }),
    makeCodexProvider({
      instanceId: codexApi,
      displayName: "OpenAI API",
      auth: { status: "authenticated", type: "apiKey", label: "OpenAI API Key" },
      usageLimits: { checkedAt: CHECKED_AT, windows: [], unavailable: { reason: "unsupported" } },
    }),
    makeCodexProvider({
      instanceId: codexLimited,
      displayName: "Legacy Only",
      models: [{ slug: "gpt-5.2", name: "GPT-5.2", isCustom: false, capabilities: null }],
    }),
  ];
  const state = buildState(providers);
  const onConfirm = vi
    .fn<(selection: ModelSelection) => Promise<boolean>>()
    .mockResolvedValue(true);
  const onOpenModelPicker = vi.fn();

  // No router needed: the switcher popover and confirm dialog render in portals only.
  await using screen = await render(
    <SwitcherHarness state={state} onConfirm={onConfirm} onOpenModelPicker={onOpenModelPicker} />,
    { router: false },
  );

  const trigger = screen.container.querySelector<HTMLButtonElement>(
    '[data-composer-account-switcher="true"]',
  );
  expect(trigger).not.toBeNull();
  expect(trigger?.textContent).toContain("Personal");
  expect(trigger?.textContent).toContain("40%");

  await page.getByRole("button", { name: /Account: Personal/i }).click();

  // Unsupported model row displays the reason and opens the regular model picker on click.
  await expect.element(page.getByText("GPT-5.4 is not available on this account.")).toBeVisible();
  await page.getByRole("button", { name: "Choose model" }).click();
  expect(onOpenModelPicker).toHaveBeenCalledTimes(1);

  // Re-open and pick the API key account; verify unknown quota has no fake percentage.
  await page.getByRole("button", { name: /Account: Personal/i }).click();
  const apiOption = document.querySelector<HTMLButtonElement>(
    `[data-account-option="${codexApi}"]`,
  );
  expect(apiOption).not.toBeNull();
  expect(apiOption?.textContent).toContain("OpenAI API");
  expect(apiOption?.textContent).not.toContain("% left");

  await page.getByRole("button", { name: /OpenAI API/i }).click();

  // Confirmation dialog warns about handoff, scope, and pay-as-you-go billing.
  await expect.element(page.getByText("Switch account for this conversation?")).toBeVisible();
  await expect.element(page.getByText(/hand off this conversation to OpenAI API/i)).toBeVisible();
  await expect.element(page.getByText(/may charge per use \(pay-as-you-go\)/i)).toBeVisible();

  // Cancelling does not switch.
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(onConfirm).not.toHaveBeenCalled();

  // Confirming switches with the preserved model and compatible options.
  await page.getByRole("button", { name: /Account: Personal/i }).click();
  await page.getByRole("button", { name: /OpenAI API/i }).click();
  await page.getByRole("button", { name: "Switch account" }).click();

  await vi.waitFor(() =>
    expect(onConfirm).toHaveBeenCalledWith(
      createModelSelection(codexApi, "gpt-5.4", [{ id: "effort", value: "high" }]),
    ),
  );
});

it("omits quota percentage on the compact button when current account usage is unknown", async () => {
  const providers = [
    makeCodexProvider({
      instanceId: codexPersonal,
      displayName: "Personal",
      usageLimits: undefined,
    }),
    makeCodexProvider({ instanceId: codexWork, displayName: "Work", usageLimits: undefined }),
  ];
  const state = buildState(providers);

  // No router needed: renders only the compact button.
  await using screen = await render(
    <SwitcherHarness state={state} onConfirm={async () => true} onOpenModelPicker={() => {}} />,
    { router: false },
  );

  const trigger = screen.container.querySelector<HTMLButtonElement>(
    '[data-composer-account-switcher="true"]',
  );
  expect(trigger?.textContent).toContain("Personal");
  expect(trigger?.textContent).not.toContain("%");
});

it("supports choosing among multiple available accounts from the usage limit banner and operating via narrow-screen overflow menu", async () => {
  const providers = [
    makeCodexProvider({
      instanceId: codexPersonal,
      displayName: "Personal",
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
    }),
    makeCodexProvider({
      instanceId: codexWork,
      displayName: "Work",
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 25,
            resetsAt: FUTURE_RESET,
          },
        ],
      },
    }),
    makeCodexProvider({
      instanceId: codexApi,
      displayName: "API Backup",
      auth: { status: "authenticated", type: "apiKey", label: "OpenAI API Key" },
      usageLimits: { checkedAt: CHECKED_AT, windows: [], unavailable: { reason: "unsupported" } },
    }),
  ];
  const state = buildState(providers);
  const onConfirm = vi
    .fn<(selection: ModelSelection) => Promise<boolean>>()
    .mockResolvedValue(true);

  // No router needed: tests the multi-account confirm dialog and compact overflow menu.
  await using _screen = await render(
    <>
      <CompactComposerControlsMenu
        runtimeMode="approval-required"
        runtimeModeOptions={[resolveRuntimeModeOption("approval-required")]}
        showPermissions={false}
        showAccount
        accountSwitcherState={state}
        onRequestAccountSwitch={() => {}}
        onOpenModelPicker={() => {}}
        onRuntimeModeChange={() => {}}
      />
      <AccountSwitchConfirmDialog
        request={{
          candidateInstanceIds: [codexWork, codexApi],
          initialInstanceId: codexWork,
        }}
        state={state}
        threadStarted
        onClose={() => {}}
        onConfirm={onConfirm}
      />
    </>,
    { router: false },
  );

  // User switches selection from Work to API Backup in the multi-account banner dialog and confirms.
  await expect.element(page.getByRole("radio", { name: /Work/i })).toBeVisible();
  await page.getByRole("radio", { name: /API Backup/i }).click();
  await expect.element(page.getByText(/may charge per use \(pay-as-you-go\)/i)).toBeVisible();
  await page.getByRole("button", { name: "Switch account" }).click();

  await vi.waitFor(() =>
    expect(onConfirm).toHaveBeenCalledWith(
      createModelSelection(codexApi, "gpt-5.4", [{ id: "effort", value: "high" }]),
    ),
  );
});

it("lets narrow-screen users inspect and pick accounts from the overflow menu", async () => {
  const providers = [
    makeCodexProvider({
      instanceId: codexPersonal,
      displayName: "Personal",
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
    }),
    makeCodexProvider({
      instanceId: codexWork,
      displayName: "Work",
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 25,
            resetsAt: FUTURE_RESET,
          },
        ],
      },
    }),
  ];
  const state = buildState(providers);
  const onRequestSwitch = vi.fn();

  // No router needed: tests the narrow-screen overflow menu popup only.
  await using _screen = await render(
    <CompactComposerControlsMenu
      runtimeMode="approval-required"
      runtimeModeOptions={[resolveRuntimeModeOption("approval-required")]}
      showPermissions={false}
      showAccount
      accountSwitcherState={state}
      onRequestAccountSwitch={onRequestSwitch}
      onOpenModelPicker={() => {}}
      onRuntimeModeChange={() => {}}
    />,
    { router: false },
  );

  await page.getByRole("button", { name: "More composer controls" }).click();
  await expect.element(page.getByText("Session: 75% left")).toBeVisible();
  await page.getByRole("button", { name: /Work/i }).click();
  expect(onRequestSwitch).toHaveBeenCalledWith(codexWork);
});
