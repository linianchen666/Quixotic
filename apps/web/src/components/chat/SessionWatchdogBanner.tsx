import type {
  OrchestrationV2SessionWatchdogState,
  OrchestrationV2ThreadShell,
  RunId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { m, type MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { formatWatchdogCountdown, useWatchdogCountdownMs } from "./SessionWatchdogControl";

export interface SessionWatchdogBannerProps {
  readonly threadRef: ScopedThreadRef;
  readonly expectedRunId: RunId | null;
  readonly supported: boolean;
  readonly threadStatus: OrchestrationV2ThreadShell["status"];
  readonly lastErrorClass: OrchestrationV2ThreadShell["lastErrorClass"];
  readonly usageLimitResetAt: string | null;
  readonly activeRunId: string | null;
  readonly requestPending: boolean;
  readonly settled: boolean;
  readonly stopRequested: boolean;
  readonly backgroundWake: boolean;
  readonly watchdog: OrchestrationV2SessionWatchdogState;
  readonly watchdogSaving: boolean;
  readonly canConfigureWatchdog: boolean;
  readonly canContinueFailedThread: boolean;
  readonly onToggleWatchdog: (enabled: boolean) => Promise<void>;
  readonly onContinueNow: (threadRef: ScopedThreadRef, expectedRunId: RunId) => Promise<boolean>;
}

function parseEpochMs(isoDate: string | null): number | null {
  if (isoDate === null) return null;
  const parsed = Date.parse(isoDate);
  return Number.isFinite(parsed) ? parsed : null;
}

async function runWithFinally<T>(task: () => Promise<T>, onFinally: () => void): Promise<T> {
  try {
    return await task();
  } finally {
    onFinally();
  }
}

function SessionWatchdogBannerActions({
  threadRef,
  expectedRunId,
  showContinueNow,
  showTurnOff,
  showTurnOn,
  watchdogSaving,
  onContinueNow,
  onToggleWatchdog,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly expectedRunId: RunId | null;
  readonly showContinueNow: boolean;
  readonly showTurnOff: boolean;
  readonly showTurnOn: boolean;
  readonly watchdogSaving: boolean;
  readonly onContinueNow: (threadRef: ScopedThreadRef, expectedRunId: RunId) => Promise<boolean>;
  readonly onToggleWatchdog: (enabled: boolean) => Promise<void>;
}) {
  const gt = useGT();
  const inFlightRef = useRef(false);
  const [continuing, setContinuing] = useState(false);

  const handleContinue = async () => {
    if (inFlightRef.current || continuing || expectedRunId === null) return;
    inFlightRef.current = true;
    setContinuing(true);
    await runWithFinally(
      () => onContinueNow(threadRef, expectedRunId),
      () => {
        inFlightRef.current = false;
        setContinuing(false);
      },
    );
  };

  return (
    <>
      {showContinueNow ? (
        <Button
          type="button"
          size="xs"
          variant="secondary"
          disabled={continuing || expectedRunId === null}
          onClick={() => void handleContinue()}
        >
          {continuing ? gt("Continuing...") : gt("Continue now")}
        </Button>
      ) : null}
      {showTurnOff ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={watchdogSaving}
          onClick={() => void onToggleWatchdog(false)}
        >
          {gt("Turn off")}
        </Button>
      ) : null}
      {showTurnOn ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={watchdogSaving}
          onClick={() => void onToggleWatchdog(true)}
        >
          {gt("Turn on auto-recover")}
        </Button>
      ) : null}
    </>
  );
}

export function useSessionWatchdogBannerItem(
  props: SessionWatchdogBannerProps | null,
  resolve: MessageResolver = m,
): ComposerBannerStackItem | null {
  const resetPassed = useDeadlinePassed(
    props === null ? null : parseEpochMs(props.usageLimitResetAt),
  );
  const remainingMs = useWatchdogCountdownMs(
    props !== null && props.supported && props.watchdog.enabled
      ? props.watchdog.nextAttemptAt
      : null,
  );
  if (props === null || !props.supported) return null;

  const isUsageLimitWaiting =
    props.lastErrorClass === "usage_limit" && (props.usageLimitResetAt === null || !resetPassed);
  const isThreadRecoverableNow =
    props.threadStatus === "failed" &&
    props.expectedRunId !== null &&
    props.activeRunId === null &&
    !props.requestPending &&
    !props.settled &&
    !props.stopRequested &&
    !props.backgroundWake &&
    !isUsageLimitWaiting &&
    props.lastErrorClass !== "permission_error" &&
    props.lastErrorClass !== "validation_error";
  const hasScheduledRetry = props.watchdog.enabled && props.watchdog.nextAttemptAt !== null;

  if (!hasScheduledRetry && !isThreadRecoverableNow) return null;

  if (hasScheduledRetry) {
    const countdownText =
      remainingMs !== null && remainingMs > 0
        ? props.watchdog.attempt > 0
          ? resolve(
              msg("Retry #{attempt} in {countdown}", {
                attempt: props.watchdog.attempt + 1,
                countdown: formatWatchdogCountdown(remainingMs),
              }),
            )
          : resolve(
              msg("Retrying in {countdown}", {
                countdown: formatWatchdogCountdown(remainingMs),
              }),
            )
        : resolve(msg("Retrying now..."));

    const showContinueNow = isThreadRecoverableNow && props.canContinueFailedThread;
    const showTurnOff = props.canConfigureWatchdog;

    return {
      id: `session-watchdog:${props.threadRef.environmentId}:${props.threadRef.threadId}`,
      variant: "warning",
      group: "environment",
      icon: <RefreshCwIcon />,
      title: resolve(msg("Automatic recovery scheduled")),
      description: countdownText,
      actions:
        showContinueNow || showTurnOff ? (
          <SessionWatchdogBannerActions
            threadRef={props.threadRef}
            expectedRunId={props.expectedRunId}
            showContinueNow={showContinueNow}
            showTurnOff={showTurnOff}
            showTurnOn={false}
            watchdogSaving={props.watchdogSaving}
            onContinueNow={props.onContinueNow}
            onToggleWatchdog={props.onToggleWatchdog}
          />
        ) : null,
    };
  }

  if (!props.canContinueFailedThread) return null;

  return {
    id: `session-watchdog:${props.threadRef.environmentId}:${props.threadRef.threadId}`,
    variant: "error",
    group: "environment",
    icon: <RefreshCwIcon />,
    title: resolve(msg("Session failed")),
    description: resolve(
      msg("Continue from where the last run stopped without losing uncommitted changes."),
    ),
    actions: (
      <SessionWatchdogBannerActions
        threadRef={props.threadRef}
        expectedRunId={props.expectedRunId}
        showContinueNow
        showTurnOff={false}
        showTurnOn={props.canConfigureWatchdog && !props.watchdog.enabled}
        watchdogSaving={props.watchdogSaving}
        onContinueNow={props.onContinueNow}
        onToggleWatchdog={props.onToggleWatchdog}
      />
    ),
  };
}
