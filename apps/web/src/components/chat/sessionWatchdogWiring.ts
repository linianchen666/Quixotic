import type {
  EnvironmentThreadShell,
  ThreadRuntimeSummary,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";

import type { SessionWatchdogBannerProps } from "./SessionWatchdogBanner";
import type { SessionWatchdogHookResult } from "./SessionWatchdogControl";

export function isSessionWatchdogEligibleThread(
  isServerThread: boolean,
  shell: EnvironmentThreadShell | null,
): boolean {
  return (
    isServerThread &&
    shell !== null &&
    shell.archivedAt === null &&
    shell.deletedAt === null &&
    shell.workflowRun == null &&
    shell.lineage.relationshipToParent !== "subagent"
  );
}

export function resolveSessionWatchdogStateInput(input: {
  readonly routeEnvironmentId: EnvironmentId;
  readonly routeThreadId: ThreadId;
  readonly activeThread: Pick<EnvironmentThreadShell, "environmentId" | "id"> | null | undefined;
  readonly isServerThread: boolean;
  readonly activeThreadShell: EnvironmentThreadShell | null;
  readonly serverSupportsWatchdog: boolean;
  readonly automaticEnvironment: boolean;
}): {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly supported: boolean;
  readonly automaticEnvironment: boolean;
} {
  return {
    environmentId: input.activeThread?.environmentId ?? input.routeEnvironmentId,
    threadId: input.activeThread?.id ?? input.routeThreadId,
    supported:
      input.serverSupportsWatchdog &&
      isSessionWatchdogEligibleThread(input.isServerThread, input.activeThreadShell),
    automaticEnvironment: input.automaticEnvironment,
  };
}

export function resolveSessionWatchdogBannerProps(input: {
  readonly activeThreadShell: EnvironmentThreadShell | null;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly serverRuntime: Pick<ThreadRuntimeSummary, "lastErrorClass" | "usageLimitResetAt"> | null;
  readonly pendingApprovalsCount: number;
  readonly pendingUserInputsCount: number;
  readonly sessionWatchdog: SessionWatchdogHookResult;
  readonly onContinueNow: SessionWatchdogBannerProps["onContinueNow"];
}): SessionWatchdogBannerProps | null {
  const { activeThreadShell, activeThreadRef, sessionWatchdog } = input;
  if (activeThreadShell === null || activeThreadRef === null || !sessionWatchdog.supported) {
    return null;
  }
  const source = activeThreadShell.source;
  return {
    threadRef: activeThreadRef,
    expectedRunId: source.latestRunId,
    supported: sessionWatchdog.supported,
    threadStatus: source.status,
    lastErrorClass:
      source.lastErrorClass ??
      activeThreadShell.runtime?.lastErrorClass ??
      input.serverRuntime?.lastErrorClass ??
      null,
    usageLimitResetAt:
      input.serverRuntime?.usageLimitResetAt ??
      source.usageLimitResetAt ??
      activeThreadShell.runtime?.usageLimitResetAt ??
      null,
    activeRunId: source.activeRunId,
    requestPending:
      source.pendingRuntimeRequest !== null ||
      activeThreadShell.hasPendingApprovals ||
      activeThreadShell.hasPendingUserInput ||
      input.pendingApprovalsCount > 0 ||
      input.pendingUserInputsCount > 0,
    settled: activeThreadShell.settledOverride === "settled",
    stopRequested: source.latestRunStopRequested === true,
    backgroundWake: source.latestRunBackgroundWake === true,
    watchdog: sessionWatchdog.state,
    watchdogSaving: sessionWatchdog.saving,
    canConfigureWatchdog: sessionWatchdog.canConfigure,
    canContinueFailedThread: sessionWatchdog.canContinue,
    onToggleWatchdog: sessionWatchdog.toggle,
    onContinueNow: input.onContinueNow,
  };
}
