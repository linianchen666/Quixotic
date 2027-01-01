import { useAtomValue } from "@effect/atom-react";
import { secondTick } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  OrchestrationV2SessionWatchdogState,
  ThreadId,
} from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { memo, useState, useSyncExternalStore } from "react";

import { m } from "../../i18n/messages";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";

const DEFAULT_WATCHDOG_STATE: OrchestrationV2SessionWatchdogState = {
  enabled: false,
  attempt: 0,
  nextAttemptAt: null,
};

export function formatWatchdogCountdown(remainingMs: number): string {
  if (remainingMs <= 0) return "0s";
  const totalSeconds = Math.ceil(remainingMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

const noSubscribe = () => () => {};
const noSnapshot = () => null;

export function useWatchdogCountdownMs(nextAttemptAt: number | null): number | null {
  const active = nextAttemptAt !== null;
  const now = useSyncExternalStore(
    active ? secondTick.subscribe : noSubscribe,
    active ? secondTick.getSnapshot : noSnapshot,
    active ? secondTick.getSnapshot : noSnapshot,
  );
  if (nextAttemptAt === null || now === null) return null;
  return Math.max(0, nextAttemptAt - now);
}

export interface SessionWatchdogHookResult {
  readonly supported: boolean;
  readonly state: OrchestrationV2SessionWatchdogState;
  readonly saving: boolean;
  readonly canConfigure: boolean;
  readonly canContinue: boolean;
  readonly toggle: (nextEnabled: boolean) => Promise<void>;
}

export function useSessionWatchdogState(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly supported: boolean;
  readonly automaticEnvironment: boolean;
}): SessionWatchdogHookResult {
  const { environmentId, threadId, supported, automaticEnvironment } = input;
  const { data } = useEnvironmentQuery(
    supported
      ? orchestrationEnvironment.v2.sessionWatchdog({
          environmentId,
          input: { threadId },
        })
      : null,
  );
  const runSetWatchdog = useAtomCommand(orchestrationEnvironment.setSessionWatchdog, {
    reportFailure: false,
  });
  const hasConfigurePermission = useAtomValue(
    orchestrationEnvironment.setSessionWatchdog.permissionAtom(environmentId),
  );
  const hasContinuePermission = useAtomValue(
    orchestrationEnvironment.continueFailedThread.permissionAtom(environmentId),
  );
  const [saving, setSaving] = useState(false);

  const canConfigure = supported && hasConfigurePermission && !automaticEnvironment;
  const canContinue = supported && hasContinuePermission;
  const state = data ?? DEFAULT_WATCHDOG_STATE;

  const toggle = async (nextEnabled: boolean) => {
    if (!canConfigure || saving) return;
    setSaving(true);
    const result = await runSetWatchdog({
      environmentId,
      input: { threadId, enabled: nextEnabled },
    });
    setSaving(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not update automatic recovery")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }
  };

  return {
    supported,
    state,
    saving,
    canConfigure,
    canContinue,
    toggle,
  };
}

export interface SessionWatchdogControlProps {
  readonly supported: boolean;
  readonly state: OrchestrationV2SessionWatchdogState;
  readonly saving: boolean;
  readonly canConfigure: boolean;
  readonly onToggle: (nextEnabled: boolean) => Promise<void>;
}

export const SessionWatchdogControl = memo(function SessionWatchdogControl({
  supported,
  state,
  saving,
  canConfigure,
  onToggle,
}: SessionWatchdogControlProps) {
  const gt = useGT();
  const remainingMs = useWatchdogCountdownMs(state.enabled ? state.nextAttemptAt : null);

  if (!supported) return null;

  const countdownLabel =
    state.enabled && state.nextAttemptAt !== null
      ? remainingMs !== null && remainingMs > 0
        ? gt("Retry in {countdown}", { countdown: formatWatchdogCountdown(remainingMs) })
        : gt("Retrying...")
      : state.enabled
        ? gt("Auto-recover on")
        : gt("Auto-recover");

  const tooltipLabel = !canConfigure
    ? gt("Pair directly with settings and thread permissions to change automatic recovery.")
    : state.enabled
      ? gt(
          "Automatic recovery is enabled for this session. Retries network failures and usage-limit resets with backoff. Click to turn off.",
        )
      : gt(
          "Turn on automatic recovery for this session. Retries network failures and usage-limit resets with backoff.",
        );

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant={state.enabled ? "secondary" : "ghost"}
          aria-pressed={state.enabled}
          aria-label={gt("Automatic session recovery")}
          disabled={saving || !canConfigure}
          onClick={() => void onToggle(!state.enabled)}
        />
      }
      label={tooltipLabel}
    >
      <RefreshCwIcon className="size-3.5" aria-hidden="true" />
      <span>{countdownLabel}</span>
    </SharedTooltipTrigger>
  );
});
