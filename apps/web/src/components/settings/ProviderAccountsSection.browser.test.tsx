import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";
import { ANTIGRAVITY_DRIVER_KIND, CODEX_DRIVER_KIND } from "./ProviderAccountsSection.logic";

const state = vi.hoisted(() => ({
  nowIso: "2026-07-24T12:00:00.000Z",
  managedPolicy: undefined as ManagedPolicySummary | undefined,
  canWriteSettings: true,
  canManageProviders: true,
  settings: null as unknown as UnifiedSettings,
  mutateProviderInstance: vi.fn(),
  onSelectInstance: vi.fn(),
  onFocusInstanceAuth: vi.fn(),
  onFocusInstanceDetail: vi.fn(),
  onUpdateInstance:
    vi.fn<
      (
        instanceId: ProviderInstanceId,
        previous: ProviderInstanceConfig,
        next: ProviderInstanceConfig,
      ) => Promise<boolean>
    >(),
  onDeleteInstance: vi.fn(),
  onResetDefaultInstance: vi.fn(),
  onUpdateSettings: vi.fn(),
  chatGptDialogProps: null as { environmentId: EnvironmentId } | null,
}));

vi.mock(import("../../hooks/useNowMinute"), () => ({
  useNowMinute: () => state.nowIso.slice(0, 16),
}));
vi.mock(import("../../state/managedPolicy"), async (original) => ({
  ...(await original()),
  useManagedPolicy: () => state.managedPolicy,
}));
vi.mock(import("../../state/session"), async (original) => {
  const scope = (environmentId: string, requested: string) =>
    environmentId === "env-alpha" &&
    (requested === "settings:write"
      ? state.canWriteSettings
      : requested === "providers:manage"
        ? state.canManageProviders
        : false);
  return {
    ...(await original()),
    useEnvironmentScope: scope as never,
    readEnvironmentScope: scope as never,
  };
});
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings) as never,
  usePersistEnvironmentProviderInstanceMutation: (() => state.mutateProviderInstance) as never,
}));
vi.mock(import("./CodexSetupSection"), async (original) => ({
  ...(await original()),
  AddManagedCodexAccountDialog: (props: { environmentId: EnvironmentId; onClose: () => void }) => {
    state.chatGptDialogProps = { environmentId: props.environmentId };
    return (
      <div role="dialog" aria-label="Add ChatGPT subscription dialog">
        <button type="button" onClick={props.onClose}>
          Close ChatGPT dialog
        </button>
      </div>
    );
  },
}));
vi.mock(import("./AcpRegistrySearchStep"), async (original) => ({
  ...(await original()),
  useAcpRegistrySearch: (() => ({
    query: "",
    setQuery: vi.fn(),
    results: [],
    loading: false,
    error: null,
    preparingId: null,
    prepare: vi.fn(),
    retry: vi.fn(),
  })) as never,
  AcpRegistrySearchStep: (() => null) as never,
}));

import { ProviderAccountsSection, type UnifiedAccountRow } from "./ProviderAccountsSection";

const envId = EnvironmentId.make("env-alpha");
const codexId = ProviderInstanceId.make("codex");
const antSubId = ProviderInstanceId.make("antigravity");
const antVertexId = ProviderInstanceId.make("antigravity_vertex");

function makeProvider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: codexId,
    driver: CODEX_DRIVER_KIND,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: state.nowIso,
    models: [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function setup() {
  state.managedPolicy = undefined;
  state.canWriteSettings = true;
  state.canManageProviders = true;
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.chatGptDialogProps = null;
  state.mutateProviderInstance.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  state.onSelectInstance.mockReset();
  state.onFocusInstanceAuth.mockReset();
  state.onFocusInstanceDetail.mockReset();
  state.onUpdateInstance.mockReset().mockResolvedValue(true);
  state.onDeleteInstance.mockReset().mockResolvedValue(undefined);
  state.onResetDefaultInstance.mockReset().mockResolvedValue(undefined);
  state.onUpdateSettings.mockReset();
}

function renderSection(props: {
  readonly readOnly?: boolean;
  readonly canWriteSettings?: boolean;
  readonly settings?: UnifiedSettings;
  readonly serverProviders: ReadonlyArray<ServerProvider>;
  readonly rows: ReadonlyArray<UnifiedAccountRow>;
  readonly selectedInstanceId?: ProviderInstanceId | null;
}) {
  const settings = props.settings ?? state.settings;
  state.settings = settings;
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <div className="@container/providers w-full">
        <ProviderAccountsSection
          environmentId={envId}
          environmentLabel="Workstation"
          readOnly={props.readOnly ?? false}
          canWriteSettings={props.canWriteSettings ?? state.canWriteSettings}
          settings={settings}
          serverProviders={props.serverProviders}
          rows={props.rows}
          selectedInstanceId={props.selectedInstanceId ?? codexId}
          onSelectInstance={state.onSelectInstance}
          onFocusInstanceAuth={state.onFocusInstanceAuth}
          onFocusInstanceDetail={state.onFocusInstanceDetail}
          onUpdateInstance={state.onUpdateInstance}
          onDeleteInstance={state.onDeleteInstance}
          onResetDefaultInstance={state.onResetDefaultInstance}
          onUpdateSettings={state.onUpdateSettings}
        />
      </div>
    </RegistryContext.Provider>,
  );
}

describe("ProviderAccountsSection", () => {
  it("shows unified Codex and Antigravity accounts with billing distinction, active usage windows, and no fabricated data", async () => {
    await page.viewport(1280, 900);
    setup();
    const providers: ServerProvider[] = [
      makeProvider({
        instanceId: codexId,
        driver: CODEX_DRIVER_KIND,
        auth: {
          status: "authenticated",
          type: "chatgpt",
          label: "ChatGPT Plus Subscription",
        },
        usageLimits: {
          checkedAt: state.nowIso,
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5-hour",
              usedPercent: 25,
              resetsAt: "2026-07-24T14:30:00.000Z",
            },
            {
              id: "expired",
              kind: "weekly",
              label: "Old weekly",
              usedPercent: 90,
              resetsAt: "2026-07-24T11:00:00.000Z",
            },
          ],
        },
      }),
      makeProvider({
        instanceId: antSubId,
        driver: ANTIGRAVITY_DRIVER_KIND,
        displayName: "Ant Personal",
        auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
        models: [
          { slug: "gemini-2.5-pro", name: "Gemini 2.5 Pro", isCustom: false, capabilities: null },
        ],
        usageLimits: {
          checkedAt: state.nowIso,
          windows: [{ id: "gemini-1", kind: "session", label: "Gemini", usedPercent: 40 }],
        },
      }),
      makeProvider({
        instanceId: antVertexId,
        driver: ANTIGRAVITY_DRIVER_KIND,
        displayName: "GCP Vertex",
        status: "error",
        auth: { status: "unauthenticated", type: "agent-platform", label: "Agent Platform" },
        models: [
          { slug: "gemini-2.5-pro", name: "Gemini 2.5 Pro", isCustom: false, capabilities: null },
        ],
      }),
    ];
    const rows: UnifiedAccountRow[] = [
      {
        instanceId: codexId,
        explicitInstance: { driver: CODEX_DRIVER_KIND, enabled: true, displayName: "Codex Work" },
        driver: CODEX_DRIVER_KIND,
        isDefault: true,
        isDirty: true,
      },
      {
        instanceId: antSubId,
        explicitInstance: {
          driver: ANTIGRAVITY_DRIVER_KIND,
          enabled: true,
          displayName: "Ant Personal",
          config: { authMethod: "oauth-personal" },
        },
        driver: ANTIGRAVITY_DRIVER_KIND,
        isDefault: true,
        isDirty: true,
      },
      {
        instanceId: antVertexId,
        explicitInstance: {
          driver: ANTIGRAVITY_DRIVER_KIND,
          enabled: true,
          displayName: "GCP Vertex",
          config: { authMethod: "agent-platform" },
        },
        driver: ANTIGRAVITY_DRIVER_KIND,
        isDefault: false,
        isDirty: true,
      },
    ];

    await using screen = await renderSection({ serverProviders: providers, rows });

    await expect.element(screen.getByText("Codex Work")).toBeVisible();
    await expect.element(screen.getByText("ChatGPT Plus Subscription")).toBeVisible();
    await expect.element(screen.getByText("75% left")).toBeVisible();
    await expect.element(screen.getByText(/resets in 2h 30m/)).toBeVisible();
    expect(document.body.textContent).not.toContain("Old weekly");

    await expect.element(screen.getByText("Ant Personal")).toBeVisible();
    await expect.element(screen.getByText("Google subscription")).toBeVisible();
    await expect.element(screen.getByText("60% left")).toBeVisible();

    await expect.element(screen.getByText("GCP Vertex")).toBeVisible();
    await expect.element(screen.getByText("Vertex AI · Pay-per-use")).toBeVisible();
    await expect.element(screen.getByText("Not connected")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(state.onFocusInstanceAuth).toHaveBeenCalledWith(antVertexId);
  });

  it("offers two clear add entry points and pre-fills Antigravity Vertex AI in the existing wizard", async () => {
    await page.viewport(1280, 900);
    setup();
    const rows: UnifiedAccountRow[] = [
      {
        instanceId: codexId,
        explicitInstance: undefined,
        driver: CODEX_DRIVER_KIND,
        isDefault: true,
        isDirty: false,
      },
    ];
    await using screen = await renderSection({ serverProviders: [makeProvider({})], rows });

    await userEvent.click(screen.getByRole("button", { name: "Add Codex" }));
    await userEvent.click(page.getByRole("menuitem", { name: "ChatGPT subscription" }));
    await expect
      .element(page.getByRole("dialog", { name: "Add ChatGPT subscription dialog" }))
      .toBeVisible();
    expect(state.chatGptDialogProps).toEqual({ environmentId: envId });
    await userEvent.click(page.getByRole("button", { name: "Close ChatGPT dialog" }));

    await userEvent.click(screen.getByRole("button", { name: "Add Antigravity" }));
    await expect
      .element(page.getByRole("menuitem", { name: "Google account (subscription)" }))
      .toBeVisible();
    await userEvent.click(page.getByRole("menuitem", { name: "Vertex AI (Agent Platform)" }));

    await expect.element(page.getByLabelText("Label")).toHaveValue("Vertex AI");
    await userEvent.click(page.getByRole("button", { name: "Next" }));
    await userEvent.click(page.getByRole("button", { name: "Add instance" }));

    expect(state.mutateProviderInstance).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "antigravity_vertex_ai",
      instance: {
        driver: ANTIGRAVITY_DRIVER_KIND,
        enabled: true,
        displayName: "Vertex AI",
        config: { authMethod: "agent-platform" },
      },
    });
    expect(state.onFocusInstanceAuth).toHaveBeenCalledWith("antigravity_vertex_ai");
  });

  it("supports renaming, removing, re-authenticating, and setting or resetting the default account", async () => {
    await page.viewport(1280, 900);
    setup();
    const providers: ServerProvider[] = [
      makeProvider({ instanceId: codexId }),
      makeProvider({
        instanceId: antVertexId,
        driver: ANTIGRAVITY_DRIVER_KIND,
        displayName: "Vertex Prod",
        auth: { status: "authenticated", type: "agent-platform" },
        models: [
          {
            slug: "gemini-2.5-pro",
            name: "Gemini 2.5 Pro",
            isCustom: false,
            isDefault: true,
            capabilities: null,
          },
        ],
      }),
    ];
    const rows: UnifiedAccountRow[] = [
      {
        instanceId: codexId,
        explicitInstance: undefined,
        driver: CODEX_DRIVER_KIND,
        isDefault: true,
        isDirty: false,
      },
      {
        instanceId: antVertexId,
        explicitInstance: {
          driver: ANTIGRAVITY_DRIVER_KIND,
          enabled: true,
          displayName: "Vertex Prod",
          config: { authMethod: "agent-platform" },
        },
        driver: ANTIGRAVITY_DRIVER_KIND,
        isDefault: false,
        isDirty: true,
      },
    ];

    await using screen = await renderSection({
      serverProviders: providers,
      rows,
      settings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        providerInstances: {
          [antVertexId]: rows[1]!.explicitInstance!,
        },
      },
    });

    await userEvent.click(screen.getByRole("button", { name: "Account actions for Vertex Prod" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Rename" }));
    const aliasInput = page.getByRole("textbox", { name: "Account alias" });
    await userEvent.clear(aliasInput);
    await userEvent.fill(aliasInput, "Vertex Team");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    expect(state.onUpdateInstance).toHaveBeenCalledWith(
      antVertexId,
      rows[1]!.explicitInstance,
      expect.objectContaining({ displayName: "Vertex Team" }),
    );

    await userEvent.click(screen.getByRole("button", { name: "Account actions for Vertex Prod" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Set as default" }));
    expect(state.onUpdateSettings).toHaveBeenCalledWith({
      defaultModelSelection: { instanceId: antVertexId, model: "gemini-2.5-pro" },
    });

    await userEvent.click(screen.getByRole("button", { name: "Account actions for Vertex Prod" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Re-authenticate" }));
    expect(state.onFocusInstanceAuth).toHaveBeenCalledWith(antVertexId);

    await userEvent.click(screen.getByRole("button", { name: "Account actions for Vertex Prod" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Remove" }));
    expect(state.onDeleteInstance).toHaveBeenCalledWith(antVertexId, rows[1]!.explicitInstance);
  });

  it("respects read-only permissions, settings write scope, and managed policy locks", async () => {
    await page.viewport(1280, 900);
    setup();
    state.managedPolicy = {
      organization: "Acme Corp",
      lockedSettings: ["defaultModelSelection"],
      limits: {
        providers: {
          allowedDrivers: [CODEX_DRIVER_KIND],
        },
      },
    };
    const rows: UnifiedAccountRow[] = [
      {
        instanceId: codexId,
        explicitInstance: undefined,
        driver: CODEX_DRIVER_KIND,
        isDefault: true,
        isDirty: false,
      },
    ];

    await using screen = await renderSection({
      readOnly: true,
      canWriteSettings: false,
      serverProviders: [makeProvider({})],
      rows,
    });

    expect(screen.getByRole("button", { name: "Add Codex" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Add Antigravity" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Account actions for Codex" }).query()).toBeNull();

    // Even when editable, disallowed driver and locked defaultModelSelection stay blocked.
    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div className="@container/providers w-full">
          <ProviderAccountsSection
            environmentId={envId}
            environmentLabel="Workstation"
            readOnly={false}
            canWriteSettings
            settings={{
              ...DEFAULT_UNIFIED_SETTINGS,
              defaultModelSelection: { instanceId: codexId, model: "gpt-5" },
            }}
            serverProviders={[makeProvider({})]}
            rows={rows}
            selectedInstanceId={codexId}
            onSelectInstance={state.onSelectInstance}
            onFocusInstanceAuth={state.onFocusInstanceAuth}
            onFocusInstanceDetail={state.onFocusInstanceDetail}
            onUpdateInstance={state.onUpdateInstance}
            onDeleteInstance={state.onDeleteInstance}
            onResetDefaultInstance={state.onResetDefaultInstance}
            onUpdateSettings={state.onUpdateSettings}
          />
        </div>
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("button", { name: "Add Antigravity" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Reset default account and model to automatic" }).query(),
    ).toBeNull();
    expect(state.onUpdateSettings).not.toHaveBeenCalled();
  });

  it("stays compact without horizontal overflow on a narrow 375px viewport", async () => {
    await page.viewport(375, 812);
    setup();
    const providers: ServerProvider[] = [
      makeProvider({
        instanceId: codexId,
        auth: {
          status: "authenticated",
          type: "chatgpt",
          label: "ChatGPT Business Premium Subscription",
        },
        usageLimits: {
          checkedAt: state.nowIso,
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5-hour",
              usedPercent: 18,
              resetsAt: "2026-07-24T15:00:00.000Z",
            },
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 42,
              resetsAt: "2026-07-29T12:00:00.000Z",
            },
          ],
        },
      }),
    ];
    const rows: UnifiedAccountRow[] = [
      {
        instanceId: codexId,
        explicitInstance: {
          driver: CODEX_DRIVER_KIND,
          enabled: true,
          displayName: "Codex Production Account Alias",
        },
        driver: CODEX_DRIVER_KIND,
        isDefault: true,
        isDirty: true,
      },
    ];

    await using screen = await renderSection({ serverProviders: providers, rows });
    await expect.element(screen.getByText("Codex Production Account Alias")).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth,
    );
  });
});
