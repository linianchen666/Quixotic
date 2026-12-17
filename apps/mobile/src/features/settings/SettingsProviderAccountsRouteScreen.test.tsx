import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const NOW = Date.parse("2026-12-17T05:00:00.000Z");
const FUTURE = "2026-12-17T07:30:00.000Z";

let mockPermitted = new Set<EnvironmentId>();
let mockTargets: Array<{
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig: ServerConfig;
}> = [];
let mockProvidersByEnv = new Map<string, ReadonlyArray<ServerProvider>>();
const mockUseEnvironmentQuery = vi.fn((_query?: unknown) => ({
  data: { phase: "idle" },
  error: null,
}));

vi.mock("react-native", () => ({
  Pressable: ({ children, onPress }: { children: ReactNode; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  TextInput: () => <input />,
  useWindowDimensions: () => ({ fontScale: 1, width: 390, height: 844 }),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (atom === "providersByEnvironmentAtom") return mockProvidersByEnv;
    return true;
  },
}));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: () => null,
  ProviderInstanceIcon: () => null,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/ControlPill", () => ({
  ControlPill: ({ label, accessibilityLabel }: { label?: string; accessibilityLabel?: string }) => (
    <button type="button">{label ?? accessibilityLabel ?? "pill"}</button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/RefreshControl", () => ({ RefreshControl: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({ label }: { label: string }) => <button type="button">{label}</button>,
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { providersByEnvironmentAtom: "providersByEnvironmentAtom" },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query?: unknown) => mockUseEnvironmentQuery(query),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providerAuthState: (target: unknown) => target,
    startProviderAuth: {},
    respondProviderAuth: {},
    completeProviderAuth: {},
    cancelProviderAuth: {},
    logoutProviderAuth: {},
    removeProviderAuthMethod: { permissionAtom: () => "permAtom" },
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () => mockPermitted,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../usage/UsageLimitsSection", () => ({
  useRefreshLimits: () => ({ now: NOW, refreshing: false, failedLabels: [], refresh: vi.fn() }),
}));
vi.mock("../usage/usageProviders", () => ({
  usageProviderKind: () => null,
  useProviderColors: () => ({}),
}));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({ title: "Env", items: [] }),
}));
vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ title, children }: { title: string; children: ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));
vi.mock("./ClaudeAccounts", () => ({
  AddClaudeAccount: () => null,
  ClaudeAccount: () => null,
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({ selectedTargets: mockTargets }),
}));

import { SettingsProviderAccountsRouteScreen } from "./SettingsProviderAccountsRouteScreen";

const ENV_ID = EnvironmentId.make("env-host");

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
    setup: { canAuthenticate: true, canInstall: true },
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
    instanceId: ProviderInstanceId.make(overrides.instanceId),
    driver: ProviderDriverKind.make(overrides.driver),
  } as unknown as ServerProvider;
}

describe("SettingsProviderAccountsRouteScreen", () => {
  beforeEach(() => {
    mockUseEnvironmentQuery.mockClear();
    const providers: ServerProvider[] = [
      makeProvider({
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex Personal",
        usageLimits: {
          checkedAt: "2026-12-17T04:55:00.000Z",
          windows: [
            { id: "primary", kind: "session", label: "5h", usedPercent: 25, resetsAt: FUTURE },
          ],
        },
      }),
      makeProvider({
        instanceId: "codex_api",
        driver: "codex",
        displayName: "Codex API",
        setup: { canAuthenticate: false, canInstall: false },
        auth: { status: "authenticated", type: "apiKey", label: "OpenAI API Key" },
      }),
      makeProvider({
        instanceId: "antigravity_work",
        driver: "antigravity",
        displayName: "Antigravity Work",
        auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
        usageLimits: {
          checkedAt: "2026-12-17T04:55:00.000Z",
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini",
              usedPercent: 10,
              resetsAt: FUTURE,
            },
          ],
        },
      }),
    ];
    mockProvidersByEnv = new Map([[ENV_ID, providers]]);
    mockTargets = [
      {
        environmentId: ENV_ID,
        label: "Work Mac",
        serverConfig: {
          providers,
          settings: { providerInstances: {}, projectSettingsOverrides: {} },
        } as unknown as ServerConfig,
      },
    ];
    mockPermitted = new Set([ENV_ID]);
  });

  it("displays Codex and Antigravity account quotas, billing notes, and desktop/web add guidance", () => {
    const html = renderToStaticMarkup(<SettingsProviderAccountsRouteScreen />);

    expect(html).toContain("Codex Personal");
    expect(html).toContain("75% left");
    expect(html).toContain("resets in 2h 30m");
    expect(html).toContain("Codex API");
    expect(html).toContain("OpenAI API Key");
    expect(html).toContain("Pay-as-you-go billing");
    expect(html).toContain("Antigravity Work");
    expect(html).toContain("90% left");
    expect(html).toContain(
      "To add another Codex or Antigravity account, configure it in desktop or web Settings on Work Mac. Credentials stay on the host.",
    );
    expect(html).not.toContain("<input");
  });

  it("renders read-only Codex and Antigravity quotas without auth RPCs when manage scope is missing", () => {
    mockPermitted = new Set();
    const html = renderToStaticMarkup(<SettingsProviderAccountsRouteScreen />);

    expect(html).toContain("Limited permissions");
    expect(html).toContain("Codex Personal");
    expect(html).toContain("75% left");
    expect(html).toContain("Antigravity Work");
    expect(html).toContain("90% left");
    expect(mockUseEnvironmentQuery).not.toHaveBeenCalled();
  });
});
