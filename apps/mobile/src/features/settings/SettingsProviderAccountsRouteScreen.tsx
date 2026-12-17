import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { T, useGT, useMessages, Var } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  ProviderDriverKind,
  type ProviderAuthResponse,
  type ServerConfig,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";
import { Pressable, ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { m } from "../../i18n/messages";

import type { MenuAction } from "@react-native-menu/menu";

import { ProviderIcon, ProviderInstanceIcon } from "../../components/ProviderIcon";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import {
  isMeteredBillingProvider,
  isMultiAccountQuotaDriver,
  resolveAccountUsageWindows,
} from "../../lib/providerAccountSwitching";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { useRefreshLimits } from "../usage/UsageLimitsSection";
import { usageProviderKind, useProviderColors } from "../usage/usageProviders";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { AddClaudeAccount, ClaudeAccount } from "./ClaudeAccounts";
import { CLAUDE_DRIVER } from "./claude-accounts";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

export function SettingsProviderAccountsRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const permittedEnvironments = useEnvironmentsWithScope(selectedTargets, AuthProvidersManageScope);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const selectedEnvironmentIds = new Set(selectedTargets.map((target) => target.environmentId));
  const { now, refreshing, refresh } = useRefreshLimits(
    selectedEnvironmentIds,
    selectedTargets.length > 0,
  );
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt("Providers")} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        refreshControl={
          selectedTargets.length > 0 ? (
            <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />
          ) : undefined
        }
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => {
            const providers = managedProviders(environment, providersByEnvironment);
            const canManage = permittedEnvironments.has(environment.environmentId);
            return (
              <SettingsSection key={environment.environmentId} title={environment.label}>
                {!canManage ? (
                  <ReadOnlyEnvironmentProviders
                    environment={environment}
                    providers={providers}
                    now={now}
                  />
                ) : (
                  <EnvironmentProviders environment={environment} providers={providers} now={now} />
                )}
              </SettingsSection>
            );
          })
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function driverInstanceCounts(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const provider of providers) {
    counts.set(provider.driver, (counts.get(provider.driver) ?? 0) + 1);
  }
  return counts;
}

function ReadOnlyEnvironmentProviders({
  environment,
  providers,
  now,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly now: number;
}) {
  const gt = useGT();
  const quotaAccounts = providers.filter((provider) => isMultiAccountQuotaDriver(provider.driver));
  const counts = driverInstanceCounts(quotaAccounts);
  return (
    <>
      <View className="gap-1 p-4">
        <Text className="text-base text-foreground">
          <T>Limited permissions</T>
        </Text>
        <Text className="text-sm text-foreground-muted">
          {gt("This session can view {environment}''s providers but can't change their settings.", {
            environment: environment.label,
          })}
        </Text>
      </View>
      {quotaAccounts.map((provider) => (
        <ReadOnlyProviderAccount
          key={provider.instanceId}
          provider={provider}
          serverConfig={environment.serverConfig}
          showInstanceBadge={(counts.get(provider.driver) ?? 0) > 1}
          now={now}
        />
      ))}
    </>
  );
}

function EnvironmentProviders({
  environment,
  providers,
  now,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly now: number;
}) {
  const gt = useGT();
  const accounts = providers.filter(
    (provider) => canManageProvider(provider) || isMultiAccountQuotaDriver(provider.driver),
  );
  const counts = driverInstanceCounts(accounts);
  // Claude has no in-app sign-in; each account is its own instance on a signed-in config folder.
  const claudeAccounts = providers.filter(
    (provider) => provider.driver === CLAUDE_DRIVER && !canManageProvider(provider),
  );
  const canAddClaude = isManagedDriverAllowed(
    environment.serverConfig.managedPolicy,
    CLAUDE_DRIVER,
  );
  const canGuideCodex = isManagedDriverAllowed(
    environment.serverConfig.managedPolicy,
    CODEX_DRIVER,
  );
  const canGuideAntigravity = isManagedDriverAllowed(
    environment.serverConfig.managedPolicy,
    ANTIGRAVITY_DRIVER,
  );
  const addAccountGuidance =
    canGuideCodex && canGuideAntigravity
      ? gt(
          "To add another {codex} or {antigravity} account, configure it in desktop or web Settings on {environment}. Credentials stay on the host.",
          { codex: "Codex", antigravity: "Antigravity", environment: environment.label },
        )
      : canGuideCodex
        ? gt(
            "To add another {provider} account, configure it in desktop or web Settings on {environment}. Credentials stay on the host.",
            { provider: "Codex", environment: environment.label },
          )
        : canGuideAntigravity
          ? gt(
              "To add another {provider} account, configure it in desktop or web Settings on {environment}. Credentials stay on the host.",
              { provider: "Antigravity", environment: environment.label },
            )
          : null;
  return (
    <>
      {accounts.map((provider, index) => (
        <ProviderAccount
          key={provider.instanceId}
          environment={environment}
          provider={provider}
          showInstanceBadge={(counts.get(provider.driver) ?? 0) > 1}
          now={now}
          divider={index > 0}
        />
      ))}
      {accounts.length === 0 ? (
        <Text className="p-4 text-foreground-muted">
          <T>Configure a provider with in-app sign-in in web or desktop Settings.</T>
        </Text>
      ) : null}
      {addAccountGuidance ? (
        <View className="border-t border-border-subtle px-4 py-3">
          <Text textRole="footnote" className="text-foreground-muted">
            {addAccountGuidance}
          </Text>
        </View>
      ) : null}
      {claudeAccounts.map((provider) => (
        <ClaudeAccount key={provider.instanceId} environment={environment} provider={provider} />
      ))}
      {canAddClaude ? <AddClaudeAccount environment={environment} /> : null}
    </>
  );
}

/** Providers the environment's managed policy allows; the rest cannot run or sign in. */
function managedProviders(
  environment: SettingsTarget,
  providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>,
) {
  return (providersByEnvironment.get(environment.environmentId) ?? []).filter((provider) =>
    isManagedDriverAllowed(environment.serverConfig.managedPolicy, provider.driver),
  );
}

function canManageProvider(provider: ServerProvider) {
  return Boolean(
    provider.setup?.canAuthenticate || (provider.driver === "acpRegistry" && provider.installed),
  );
}

function ProviderAccount({
  environment,
  provider,
  showInstanceBadge,
  now,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly showInstanceBadge: boolean;
  readonly now: number;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const removeMethod = useAtomCommand(serverEnvironment.removeProviderAuthMethod, options);
  const canRemoveMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  // Matches ListRowLayout: large text stacks the action below instead of squeezing the status.
  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const state = auth.data;
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !auth.error &&
    state?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (!provider.setup && isMultiAccountQuotaDriver(provider.driver)) ||
      (provider.driver === "acpRegistry" && state?.methods?.length === 0));
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl;
  const disabled = pending || auth.error !== null || isDiscovering;
  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await command();
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt("Could not update provider sign-in."),
      );
    }
    return false;
  }
  function send(response: ProviderAuthResponse) {
    if (!state?.flowId || !interaction) return Promise.resolve(false);
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: state.flowId!, interactionId: interaction.id, response },
      }),
    );
  }
  function field(name: string, label: string, secret: boolean) {
    return (
      <TextInput
        accessibilityLabel={label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={label}
        secureTextEntry={secret}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        maxLength={secret && interaction?.type === "terminal" ? 4_095 : 16_384}
        value={values[name] ?? ""}
        onChangeText={(value) => setDraft({ id: draftId, values: { ...values, [name]: value } })}
      />
    );
  }
  const name = resolveProviderInstanceDisplayName({
    instanceId: provider.instanceId,
    driver: provider.driver,
    displayName: provider.displayName,
  });
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const plan = signedIn && !active && provider.enabled ? provider.auth.label?.trim() : undefined;
  const methods = state?.methods ?? [];
  // The status line says why a provider that is missing or turned off can't sign in.
  const canSignIn =
    !active &&
    !needsExternalSetup &&
    (provider.setup?.canAuthenticate === true ||
      (provider.driver === "acpRegistry" && provider.setup?.canAuthenticate !== false)) &&
    provider.enabled &&
    provider.installed;
  const signInDisabled = disabled || state === null;
  const canSignOut =
    !active && signedIn && Boolean(provider.auth.canLogout ?? provider.setup?.canAuthenticate);
  const showCallback =
    Boolean(url) && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const status =
    active || state?.phase === "failed" || state?.phase === "cancelled"
      ? state.message
      : !provider.enabled
        ? gt("Turned off")
        : signedIn
          ? gt("Signed in")
          : isDiscovering
            ? gt("Discovering sign-in methods…")
            : needsExternalSetup
              ? gt("No in-app sign-in advertised. Follow the provider's docs to finish setup.")
              : !provider.installed
                ? gt("Not installed")
                : usesCredentials
                  ? gt("Connect to load models")
                  : gt("Not signed in");
  // A provider with several sign-in methods picks one from a menu on the same control.
  const methodActions: MenuAction[] = methods.map((method) => ({
    id: `method:${method.id}`,
    title: method.name,
  }));
  const removableMethods = methods.filter((method) => method.canRemove);
  const removeActions: MenuAction[] = removableMethods.length
    ? [
        {
          id: "remove",
          title: gt("Remove incomplete connection"),
          attributes: { disabled: disabled || active || !canRemoveMethod },
          subactions: removableMethods.map((method) => ({
            id: `remove:${method.id}`,
            title: method.name,
            attributes: { destructive: true, disabled: disabled || active || !canRemoveMethod },
          })),
        },
      ]
    : [];
  function startSignIn(methodId?: string) {
    void run(() => start(methodId ? { environmentId, input: { instanceId, methodId } } : target));
  }
  function signOut() {
    Dialog.alert(
      gt("Sign out?"),
      gt(
        "Running threads sharing this sign-in on {environment} will stop. Thread history is kept.",
        { environment: environment.label },
      ),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Sign out"),
          style: "destructive",
          onPress: () => {
            void run(() => logout(target));
          },
        },
      ],
    );
  }
  function onMenuAction(id: string) {
    if (id === "signOut") signOut();
    // iOS keeps a disabled submenu's children selectable, so sign-in guards here too.
    else if (signInDisabled) return;
    else if (id.startsWith("remove:")) {
      if (active || !canRemoveMethod) return;
      const methodId = id.slice("remove:".length);
      if (!removableMethods.some((method) => method.id === methodId)) return;
      void run(() => removeMethod({ environmentId, input: { instanceId, methodId } }));
    } else if (id.startsWith("method:")) startSignIn(id.slice("method:".length));
    else if (id === "change") startSignIn();
  }
  const accountActions: MenuAction[] = [
    ...removeActions,
    ...(canSignIn
      ? [
          {
            id: "change",
            title: gt("Change account"),
            image: "person.crop.circle",
            attributes: { disabled: signInDisabled },
            ...(methodActions.length > 1
              ? {
                  subactions: methodActions.map((action) => ({
                    ...action,
                    attributes: { disabled: signInDisabled },
                  })),
                }
              : {}),
          },
        ]
      : []),
    ...(canSignOut
      ? [
          {
            id: "signOut",
            title: gt("Sign out"),
            image: "rectangle.portrait.and.arrow.right",
            attributes: { destructive: true, disabled: disabled || state === null },
          },
        ]
      : []),
  ];
  const trailing = pending ? (
    <View className="h-11 w-11 items-center justify-center">
      <AppActivityIndicator colorClassName="accent-icon" />
    </View>
  ) : needsExternalSetup && provider.setup?.documentationUrl ? (
    <ControlPill
      variant="pill"
      label={gt("Docs")}
      onPress={() => {
        void tryOpenExternalUrl(provider.setup!.documentationUrl!).then((opened) => {
          if (!opened) setError(gt("Could not open the provider docs."));
        });
      }}
    />
  ) : active && state?.flowId ? (
    <ControlPill
      variant="pill"
      label={gt("Cancel")}
      accessibilityLabel={gt("Cancel {provider} sign-in", { provider: name })}
      disabled={disabled}
      onPress={() => {
        void run(() => cancel({ environmentId, input: { instanceId, flowId: state.flowId! } }));
      }}
    />
  ) : signedIn && !active && accountActions.length > 0 ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt("{provider} account options", { provider: name })}
      title={name}
      actions={accountActions}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill
        icon="ellipsis"
        accessibilityLabel={gt("{provider} account options", { provider: name })}
      />
    </Menu>
  ) : canSignIn && !signedIn && methodActions.length > 1 && !signInDisabled ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt("Sign in to {provider}", { provider: name })}
      title={gt("Sign in with")}
      actions={[...methodActions, ...removeActions]}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill
        variant="primary"
        label={gt("Sign in")}
        accessibilityLabel={gt("Sign in to {provider}", { provider: name })}
      />
    </Menu>
  ) : canSignIn && !signedIn ? (
    <ControlPill
      variant="primary"
      label={usesCredentials ? gt("Connect") : gt("Sign in")}
      accessibilityLabel={
        usesCredentials
          ? gt("Connect to {provider}", { provider: name })
          : gt("Sign in to {provider}", { provider: name })
      }
      disabled={signInDisabled}
      onPress={() => startSignIn()}
    />
  ) : null;
  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <View
        className={
          stacked
            ? "min-h-16 items-start gap-3 px-4 py-3"
            : "min-h-16 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <ProviderAccountSummary
          key={email}
          provider={provider}
          name={name}
          status={status}
          plan={plan}
          email={email}
          showInstanceBadge={showInstanceBadge}
        />
        {trailing}
      </View>
      {isMultiAccountQuotaDriver(provider.driver) && provider.enabled ? (
        <ProviderAccountQuota
          provider={provider}
          serverConfig={environment.serverConfig}
          now={now}
        />
      ) : null}
      {interaction?.type === "deviceCode" ||
      interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      showCallback ||
      error ||
      auth.error ? (
        <View className="gap-2 px-4 pb-3">
          {interaction?.type === "deviceCode" ? (
            <Text selectable className="text-foreground">
              <T>
                Enter code <Var>{interaction.userCode}</Var> on the sign-in page.
              </T>
            </Text>
          ) : null}
          {interaction?.type === "terminal" ? (
            <>
              <ScrollView className="max-h-64" nestedScrollEnabled>
                <Text selectable className="font-mono text-sm text-foreground">
                  {interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")}
                </Text>
              </ScrollView>
              {field("input", gt("Terminal response"), true)}
              <SettingsActionRow
                icon="arrow.up"
                label={gt("Send response")}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "terminal", data: `${values.input ?? ""}\r` }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {interaction?.type === "credentials" ? (
            <>
              {interaction.fields.map((entry) => (
                <View key={entry.name}>{field(entry.name, entry.label, entry.secret)}</View>
              ))}
              <SettingsActionRow
                icon="person.crop.circle"
                label={gt("Connect")}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "credentials", values }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {showCallback ? (
            <>
              {field("callback", gt("Final localhost URL"), false)}
              <SettingsActionRow
                icon="arrow.right"
                label={gt("Continue")}
                disabled={disabled || !values.callback?.trim()}
                onPress={() => {
                  if (!state?.flowId) return;
                  void run(() =>
                    complete({
                      environmentId,
                      input: { instanceId, flowId: state.flowId!, callbackUrl: values.callback! },
                    }),
                  ).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {error || auth.error ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {error ?? auth.error}
            </Text>
          ) : null}
        </View>
      ) : null}
      {url ? (
        <SettingsActionRow
          icon="globe"
          label={gt("Open sign-in page")}
          disabled={disabled}
          onPress={() => {
            void (async () => {
              if (
                interaction?.type === "browser" &&
                interaction.requiresConsent &&
                !(await send({ type: "browser", action: "accept" }))
              )
                return;
              if (!(await tryOpenExternalUrl(url, "provider-auth")))
                setError(gt("Could not open the sign-in page."));
            })().catch(() => setError(gt("Could not open the sign-in page.")));
          }}
        />
      ) : null}
    </View>
  );
}

function ReadOnlyProviderAccount({
  provider,
  serverConfig,
  showInstanceBadge,
  now,
}: {
  readonly provider: ServerProvider;
  readonly serverConfig: Pick<ServerConfig, "settings">;
  readonly showInstanceBadge: boolean;
  readonly now: number;
}) {
  const gt = useGT();
  const name = resolveProviderInstanceDisplayName({
    instanceId: provider.instanceId,
    driver: provider.driver,
    displayName: provider.displayName,
  });
  const signedIn = provider.auth.status === "authenticated";
  const status = !provider.enabled
    ? gt("Turned off")
    : signedIn
      ? gt("Signed in")
      : !provider.installed
        ? gt("Not installed")
        : gt("Not signed in");
  const email = signedIn && provider.enabled ? provider.auth.email?.trim() : undefined;
  const plan = signedIn && provider.enabled ? provider.auth.label?.trim() : undefined;
  return (
    <View className="border-t border-border-subtle">
      <View className="min-h-16 flex-row items-center gap-3 px-4 py-3">
        <ProviderAccountSummary
          key={email}
          provider={provider}
          name={name}
          status={status}
          plan={plan}
          email={email}
          showInstanceBadge={showInstanceBadge}
        />
      </View>
      {provider.enabled ? (
        <ProviderAccountQuota provider={provider} serverConfig={serverConfig} now={now} />
      ) : null}
    </View>
  );
}

function ProviderAccountQuotaWindowRow({
  window,
  color,
  now,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string | null;
  readonly now: number;
}) {
  const messages = useMessages();
  const remaining = remainingPercent(window);
  const resetsIn = formatResetsIn(window, now, messages, "full");
  return (
    <View className="gap-1">
      <View className="flex-row items-baseline justify-between gap-2">
        <Text className="text-xs text-foreground-muted">{window.label}</Text>
        <View className="flex-row items-baseline gap-2">
          {resetsIn ? (
            <Text className="text-2xs tabular-nums text-foreground-tertiary">{resetsIn}</Text>
          ) : null}
          <Text className="text-xs font-t3-medium tabular-nums text-foreground">
            <T>
              <Var>{remaining}</Var>% left
            </T>
          </Text>
        </View>
      </View>
      <View className="h-1.5 flex-row overflow-hidden rounded-full bg-subtle">
        <View
          className={
            remaining <= 10
              ? "h-full rounded-full bg-red-500"
              : remaining <= 30
                ? "h-full rounded-full bg-amber-500"
                : "h-full rounded-full bg-foreground"
          }
          style={[{ flex: remaining }, remaining > 30 && color ? { backgroundColor: color } : null]}
        />
        <View style={{ flex: 100 - remaining }} />
      </View>
    </View>
  );
}

function ProviderAccountQuota({
  provider,
  serverConfig,
  now,
}: {
  readonly provider: ServerProvider;
  readonly serverConfig: Pick<ServerConfig, "settings">;
  readonly now: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const colors = useProviderColors();
  const kind = usageProviderKind(provider.driver);
  const color = normalizeProviderAccentColor(provider.accentColor) ?? (kind ? colors[kind] : null);
  const windows = resolveAccountUsageWindows(provider, undefined, now);
  const metered = isMeteredBillingProvider(provider, serverConfig);
  const externalUsage = provider.usageLimits?.externalUsage;

  if (windows.length > 0) {
    return (
      <View className="gap-2 px-4 pb-3">
        {windows.map((window) => (
          <ProviderAccountQuotaWindowRow key={window.id} window={window} color={color} now={now} />
        ))}
      </View>
    );
  }
  if (metered) {
    return (
      <View className="px-4 pb-3">
        <Text textRole="footnote" className="text-foreground-muted">
          {gt("Pay-as-you-go billing · no subscription quota windows")}
        </Text>
      </View>
    );
  }
  if (externalUsage && provider.auth.status === "authenticated") {
    return (
      <View className="flex-row items-center justify-between gap-2 px-4 pb-3">
        <Text textRole="footnote" className="shrink text-foreground-muted">
          {provider.usageLimits?.unavailable?.message ?? gt("Usage limits are managed externally.")}
        </Text>
        <Pressable
          accessibilityRole="link"
          className="min-h-8 justify-center active:opacity-70"
          onPress={() => void tryOpenExternalUrl(externalUsage.url)}
        >
          <Text className="text-xs font-t3-medium text-primary">
            <T>Manage usage</T>
          </Text>
        </Pressable>
      </View>
    );
  }
  if (
    provider.usageLimits &&
    !(
      provider.usageLimits.unavailable?.reason === "unsupported" &&
      !provider.usageLimits.unavailable.message
    )
  ) {
    const notice = limitsNotice(provider.usageLimits, messages);
    if (notice) {
      return (
        <View className="px-4 pb-3">
          <Text textRole="footnote" className="text-foreground-muted">
            {notice}
          </Text>
        </View>
      );
    }
  }
  return null;
}

function ProviderAccountSummary({
  provider,
  name,
  status,
  plan,
  email,
  showInstanceBadge,
}: {
  readonly provider: ServerProvider;
  readonly name: string;
  readonly status: string | null | undefined;
  readonly plan: string | undefined;
  readonly email: string | undefined;
  readonly showInstanceBadge: boolean;
}) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const showIcon = showInstanceBadge || isMultiAccountQuotaDriver(provider.driver);
  const icon = showIcon ? (
    showInstanceBadge ? (
      <ProviderInstanceIcon
        provider={provider.driver}
        iconUrl={provider.iconUrl}
        displayName={name}
        accentColor={provider.accentColor}
        showBadge
        size={18}
      />
    ) : (
      <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={18} />
    )
  ) : null;
  const detailParts = [status, plan, email ? (revealed ? email : "••••••@••••••") : null].filter(
    Boolean,
  );
  const detailText = detailParts.join(" · ");
  const content = (
    <View className="flex-row items-center gap-2.5">
      {icon ? <View className="shrink-0">{icon}</View> : null}
      <View className="min-w-0 flex-1 gap-0.5">
        <Text textRole="body" className="text-foreground" numberOfLines={1}>
          {name}
        </Text>
        {detailText ? (
          <Text
            accessibilityLiveRegion="polite"
            textRole="footnote"
            className="text-foreground-muted"
          >
            {detailText}
          </Text>
        ) : null}
      </View>
    </View>
  );
  if (!email) {
    return (
      <View
        accessible
        accessibilityLabel={[name, status, plan].filter(Boolean).join(", ")}
        className="min-w-0 shrink grow"
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[name, status, plan, revealed ? email : null].filter(Boolean).join(", ")}
      accessibilityHint={revealed ? gt("Hides the account email") : gt("Reveals the account email")}
      onPress={() => setRevealed((value) => !value)}
      className="min-w-0 shrink grow"
    >
      {content}
    </Pressable>
  );
}
