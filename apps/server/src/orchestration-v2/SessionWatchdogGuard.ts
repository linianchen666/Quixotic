import type {
  CommandId,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  RunId,
} from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  orchestrationV2WorktreePending,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { isActiveRun } from "./CommandPolicy.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { isWatchdogNetworkFailure } from "./SessionWatchdogPolicy.ts";

export type WatchdogMode = "auto" | "manual";

// Server-only precondition. Never let a client supply a continuation source over the wire.
export const WatchdogSource = Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly runId: RunId;
      readonly worktreePath: string | null;
      readonly mode?: WatchdogMode;
    }
  | undefined
>("quixotic-cli/WatchdogSource", { defaultValue: () => undefined });

// A held queue or a later silent run can be hidden from the shell. Apply the
// same check before Git capture and under the command lock at dispatch.
export function watchdogSourceRun(
  thread: OrchestrationV2ThreadShell,
  { runs, turnItems }: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
) {
  const latest = latestExecutedRun(runs);
  const failure = latestRootProviderFailure(latest, turnItems);
  if (
    latest?.status !== "failed" ||
    latest.id !== thread.latestRunId ||
    (failure !== null && thread.lastErrorClass !== failure.class) ||
    latest.providerInstanceId !== thread.providerInstanceId ||
    runs.some((run) => isActiveRun(run) || run.status === "queued") ||
    orchestrationV2WorktreePending(thread.worktreePath, runs)
  )
    return null;
  return latest;
}

export function watchdogWindow(
  thread: OrchestrationV2ThreadShell,
  mode: WatchdogMode = "auto",
): number | null {
  if (
    thread.status !== "failed" ||
    !thread.latestRunId ||
    thread.activeRunId ||
    thread.latestRunStopRequested ||
    thread.archivedAt ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest ||
    thread.lineage.relationshipToParent === "subagent" ||
    thread.workflowRun ||
    thread.latestRunBackgroundWake
  )
    return null;
  const snooze = thread.snoozedUntil ? DateTime.toEpochMillis(thread.snoozedUntil) : 0;
  if (thread.lastErrorClass === "usage_limit") {
    if (!thread.usageLimitResetAt) return null;
    const reset = Date.parse(thread.usageLimitResetAt);
    if (
      !Number.isFinite(reset) ||
      reset <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
    )
      return null;
    if (mode === "manual") return reset;
    // UsageLimitRecoveryWorker can automatically snooze without arranging a send.
    // A manual update (including cancellation) or an armed resume takes precedence.
    const recovery = thread.limitRecovery;
    if (
      recovery?.runId === thread.latestRunId &&
      (recovery.autoResume ||
        !recovery.snooze ||
        recovery.requestId !== `limit-arm:${thread.id}:${thread.latestRunId}:${reset}`)
    )
      return null;
    return Math.max(reset, snooze);
  }
  if (mode === "manual") {
    return thread.lastErrorClass === "permission_error" ? null : 0;
  }
  return isWatchdogNetworkFailure(thread) ? snooze : null;
}
