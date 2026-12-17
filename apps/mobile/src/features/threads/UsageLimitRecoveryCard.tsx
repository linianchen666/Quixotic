import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { HandoffEndpoints } from "@t3tools/client-runtime/handoff";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { AsyncResult } from "effect/reactivity";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { limitRecoveryOwnsSnooze } from "@t3tools/client-runtime/state/thread-execution";
import type {
  EnvironmentId,
  ModelSelection,
  ServerConfig as T3ServerConfig,
} from "@t3tools/contracts";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_USAGE_URL,
  CHATGPT_WORKSPACE_ADMIN_REQUEST,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import * as Clipboard from "expo-clipboard";
import { T, useGT, useMessages } from "gt-react-native";
import { m } from "../../i18n/messages";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { useDeadlinePassed, useNowAfter, useNowMinuteMs } from "../../lib/clock";
import { serverConfigForCwd } from "../../lib/modelOptions";
import {
  buildAccountSwitchConfirmation,
  formatAccountQuotaSummary,
  resolveSessionAccountSwitchState,
  type AccountSwitchCandidate,
} from "../../lib/providerAccountSwitching";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

export function UsageLimitRecoveryCard({
  thread,
  environmentId,
  serverConfig,
  threadCwd,
  canOperateThread = true,
  canSwitchProvider = true,
  activeThreadBusy = false,
  queueCount = 0,
  queuedRunEditing = false,
  pendingHandoff,
  onSwitchAccount,
}: {
  thread: EnvironmentThreadShell;
  environmentId: EnvironmentId;
  serverConfig?: T3ServerConfig | null;
  threadCwd?: string | null;
  canOperateThread?: boolean;
  canSwitchProvider?: boolean;
  activeThreadBusy?: boolean;
  queueCount?: number;
  queuedRunEditing?: boolean;
  pendingHandoff?: HandoffEndpoints | null;
  onSwitchAccount?: (selection: ModelSelection) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const resetAt = thread.runtime?.usageLimitResetAt ?? null;
  const now = useNowAfter(resetAt === null ? null : Date.parse(resetAt));
  const canSchedule =
    thread.settledOverride !== "settled" &&
    resetAt !== null &&
    Date.parse(resetAt) > Date.parse(thread.latestRun?.completedAt ?? thread.updatedAt);
  const resetPassed = useDeadlinePassed(resetAt === null ? null : Date.parse(resetAt));
  const runId = thread.latestRun?.runId;
  const recovery = thread.limitRecovery;
  const scheduled =
    recovery?.runId === runId && recovery?.resetAt === resetAt && recovery?.autoResume;
  const displayAt =
    canSchedule &&
    scheduled &&
    resetAt &&
    thread.snoozedUntil &&
    Date.parse(thread.snoozedUntil) > Date.parse(resetAt)
      ? thread.snoozedUntil
      : resetAt;
  const displayPassed = useDeadlinePassed(displayAt === null ? null : Date.parse(displayAt));
  const [copied, setCopied] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const code = thread.runtime?.lastErrorCode;
  // OpenAI's partner guidelines specify the ChatGPT notice and its action.
  const workspaceLimit = code === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || code === CHATGPT_USAGE_LIMIT_CODE;
  if (
    thread.runtime?.status !== "failed" ||
    // Older servers report ChatGPT sharing limits as provider errors.
    (thread.runtime.lastErrorClass !== "usage_limit" && !chatGptLimit) ||
    !runId
  )
    return null;
  const resumes = canSchedule && scheduled;
  const resumesUpcoming = resumes && !displayPassed;
  const shownAt = resumesUpcoming ? displayAt : resetAt;
  const resetDate = shownAt
    ? new Date(shownAt).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : null;
  const resetText =
    resetDate === null
      ? null
      : resumesUpcoming
        ? gt("Resumes {date}.", { date: resetDate })
        : resetPassed
          ? gt("Reset {date}.", { date: resetDate })
          : gt("Resets {date}.", { date: resetDate });
  const snoozed =
    limitRecoveryOwnsSnooze({
      runId,
      resetAt,
      recovery,
      snoozedUntil: thread.snoozedUntil,
    }) && !resetPassed;
  async function toggle(action: "resume" | "snooze") {
    if (!resetAt || !runId || !canSchedule) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      setError(gt("The reset time has passed. Retry the thread manually."));
      return;
    }
    setPending(true);
    setError(null);
    const result = await updateMetadata({
      environmentId,
      input: {
        threadId: thread.id,
        limitRecovery: {
          runId,
          resetAt,
          ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
        },
      },
    });
    setPending(false);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(errorDisplayMessage(cause, m) ?? gt("Could not change limit recovery."));
    }
  }
  const action = workspaceLimit
    ? {
        label: gt("Copy request for admin"),
        role: "button" as const,
        run: () => {
          setError(null);
          setCopied(false);
          setActionPending(true);
          void Clipboard.setStringAsync(CHATGPT_WORKSPACE_ADMIN_REQUEST)
            .then(
              () => setCopied(true),
              () => setError(gt("Could not copy the request. Try again.")),
            )
            .finally(() => setActionPending(false));
        },
      }
    : {
        label: gt("Manage usage"),
        role: "link" as const,
        run: () => {
          setError(null);
          setActionPending(true);
          void tryOpenExternalUrl(CHATGPT_USAGE_URL)
            .then((opened) => {
              if (!opened)
                setError(gt("Could not open ChatGPT. Go to chatgpt.com → Settings → Usage."));
            })
            .finally(() => setActionPending(false));
        },
      };
  const cwdServerConfig = serverConfigForCwd(serverConfig ?? null, threadCwd ?? null);
  const currentSelection = thread.modelSelection ?? null;
  const accountSwitchState =
    onSwitchAccount && !queuedRunEditing && currentSelection !== null
      ? resolveSessionAccountSwitchState({
          serverConfig: cwdServerConfig,
          currentSelection,
          projectId: thread.projectId ?? null,
          lockedProviderInstanceId: canSwitchProvider ? undefined : currentSelection.instanceId,
          canOperate: canOperateThread,
          now,
          hasThreadHistory: true,
        })
      : null;
  const stagedAccountName = (() => {
    if (!pendingHandoff || !cwdServerConfig) return null;
    const provider = cwdServerConfig.providers.find(
      (candidate) => candidate.instanceId === pendingHandoff.to.instanceId,
    );
    if (!provider) return null;
    return resolveProviderInstanceDisplayName({
      instanceId: provider.instanceId,
      driver: provider.driver,
      displayName:
        provider.displayName ??
        cwdServerConfig.settings?.providerInstances[provider.instanceId]?.displayName,
    });
  })();
  const confirmAccountSwitch = (target: AccountSwitchCandidate, confirmedAt: number) => {
    if (!accountSwitchState || !target.nextSelection || !onSwitchAccount) return;
    const nextSelection = target.nextSelection;
    Dialog.confirm({
      ...buildAccountSwitchConfirmation(
        {
          fromName: accountSwitchState.current.displayName,
          target,
          modelLabel: accountSwitchState.modelLabel,
          serverConfig: cwdServerConfig,
          activeThreadBusy,
          queueCount,
          hasThreadHistory: true,
          now: confirmedAt,
        },
        messages,
      ),
      onConfirm: () => {
        onSwitchAccount(nextSelection);
        setPickerOpen(false);
      },
    });
  };
  const showSwitchAction = Boolean(accountSwitchState?.canSwitch);
  return (
    <View
      accessibilityRole={chatGptLimit ? "alert" : undefined}
      className="mx-3 mb-2 flex-row gap-2 rounded-xl border border-warning-foreground/25 bg-screen p-3"
    >
      {chatGptLimit ? (
        <View className="pt-0.5">
          <ProviderIcon provider="codex" size={16} />
        </View>
      ) : null}
      <View className="min-w-0 flex-1 gap-1">
        {chatGptLimit ? (
          <Text className="text-sm font-t3-medium text-foreground">
            <T>ChatGPT usage limit reached</T>
          </Text>
        ) : null}
        <Text
          className={
            chatGptLimit ? "text-sm text-foreground-muted" : "text-sm text-warning-foreground"
          }
        >
          {workspaceLimit
            ? copied
              ? gt("Request copied. Send it to your workspace admin.")
              : gt(
                  "You've reached your workspace's limit for using your ChatGPT plan in other apps. Copy a request to ask your workspace admin for increased usage limits.",
                )
            : chatGptLimit
              ? (resetText ?? gt("Review your usage settings in ChatGPT."))
              : resetDate !== null
                ? resumesUpcoming
                  ? gt("Usage limit reached. Resumes {date}.", { date: resetDate })
                  : resetPassed
                    ? gt("Usage limit reached. Reset {date}.", { date: resetDate })
                    : gt("Usage limit reached. Resets {date}.", { date: resetDate })
                : gt(
                    "Usage limit reached. The provider did not report a reset time. Retry manually when your limit is available.",
                  )}
        </Text>
        {stagedAccountName ? (
          <Text className="text-xs text-foreground-muted">
            {gt("Next message will switch to {account}. Send a message when ready.", {
              account: stagedAccountName,
            })}
          </Text>
        ) : null}
        {chatGptLimit || canSchedule || showSwitchAction ? (
          // The margins cancel the 44pt touch height so the links sit 8pt under the text.
          <View className="-mb-3 -mt-2 flex-row flex-wrap gap-x-4">
            {chatGptLimit ? (
              <RecoveryAction
                label={action.label}
                role={action.role}
                disabled={actionPending}
                onPress={action.run}
              />
            ) : null}
            {showSwitchAction && accountSwitchState ? (
              <RecoveryAction
                label={
                  pickerOpen && accountSwitchState.switchableTargets.length > 1
                    ? gt("Hide accounts")
                    : gt("Switch account")
                }
                disabled={pending || actionPending}
                onPress={() => {
                  if (accountSwitchState.switchableTargets.length === 1) {
                    confirmAccountSwitch(accountSwitchState.switchableTargets[0]!, now);
                  } else {
                    setPickerOpen((open) => !open);
                  }
                }}
              />
            ) : null}
            {canSchedule ? (
              <>
                <RecoveryAction
                  label={
                    scheduled
                      ? gt("Cancel auto-resume")
                      : resetPassed
                        ? gt("Resume now")
                        : gt("Resume at reset")
                  }
                  disabled={pending}
                  onPress={() => void toggle("resume")}
                />
                <RecoveryAction
                  label={snoozed ? gt("Wake now") : gt("Snooze until reset")}
                  disabled={pending || (!snoozed && resetPassed)}
                  onPress={() => void toggle("snooze")}
                />
              </>
            ) : null}
          </View>
        ) : null}
        {pickerOpen && accountSwitchState && accountSwitchState.switchableTargets.length > 1 ? (
          <UsageLimitAccountPicker
            targets={accountSwitchState.switchableTargets}
            modelSlug={accountSwitchState.modelSlug}
            serverConfig={cwdServerConfig}
            onSelect={confirmAccountSwitch}
          />
        ) : null}
        {error ? (
          <Text accessibilityRole="alert" className="text-sm text-destructive">
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function UsageLimitAccountPicker(props: {
  readonly targets: readonly AccountSwitchCandidate[];
  readonly modelSlug: string;
  readonly serverConfig: T3ServerConfig | null;
  readonly onSelect: (target: AccountSwitchCandidate, now: number) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const now = useNowMinuteMs();
  return (
    <View className="mt-2 overflow-hidden rounded-lg border border-border-subtle bg-grouped-card">
      {props.targets.map((target, index) => {
        const quota = formatAccountQuotaSummary(
          {
            provider: target.provider,
            serverConfig: props.serverConfig,
            model: props.modelSlug,
            now,
          },
          messages,
        );
        return (
          <Pressable
            key={target.provider.instanceId}
            accessibilityRole="button"
            accessibilityLabel={[
              gt("Switch to {account}", { account: target.displayName }),
              quota,
              target.isMetered ? gt("Pay-as-you-go") : null,
            ]
              .filter(Boolean)
              .join(", ")}
            onPress={() => props.onSelect(target, now)}
            className={
              index > 0
                ? "min-h-11 gap-0.5 border-t border-border-subtle px-3 py-2 active:bg-subtle"
                : "min-h-11 gap-0.5 px-3 py-2 active:bg-subtle"
            }
          >
            <View className="flex-row items-center gap-2">
              <Text className="min-w-0 shrink text-sm font-t3-medium text-foreground">
                {target.displayName}
              </Text>
              {target.isMetered ? (
                <Text className="text-2xs font-t3-medium text-warning-foreground">
                  {gt("Pay-as-you-go")}
                </Text>
              ) : null}
            </View>
            {quota ? (
              <Text
                className={
                  target.exhaustedWindow
                    ? "text-xs text-warning-foreground"
                    : "text-xs text-foreground-muted"
                }
              >
                {quota}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

function RecoveryAction(props: {
  readonly label: string;
  readonly role?: "button" | "link";
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole={props.role ?? "button"}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={{ left: 8, right: 8 }}
      onPress={props.onPress}
      className="min-h-11 justify-center active:opacity-70"
    >
      <Text
        className={
          props.disabled
            ? "text-sm font-t3-medium text-foreground-muted"
            : "text-sm font-t3-medium text-primary"
        }
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
