import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { RunId, ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import {
  readEnvironmentServerConfigLoaded,
  readEnvironmentSupportsSessionWatchdog,
} from "../state/entities";
import { orchestrationEnvironment } from "../state/orchestration";
import { useAtomCommand } from "../state/use-atom-command";

const inFlightContinues = new Set<string>();

function continueFlightKey(threadRef: ScopedThreadRef, expectedRunId: RunId): string {
  return JSON.stringify([threadRef.environmentId, threadRef.threadId, expectedRunId]);
}

async function runWithFinally<T>(task: () => Promise<T>, onFinally: () => void): Promise<T> {
  try {
    return await task();
  } finally {
    onFinally();
  }
}

export function useContinueFailedThread(): (
  threadRef: ScopedThreadRef,
  expectedRunId: RunId | null | undefined,
) => Promise<boolean> {
  const runContinue = useAtomCommand(orchestrationEnvironment.continueFailedThread, {
    reportFailure: false,
  });

  return async (
    threadRef: ScopedThreadRef,
    expectedRunId: RunId | null | undefined,
  ): Promise<boolean> => {
    if (expectedRunId == null || expectedRunId.trim().length === 0) {
      return false;
    }

    if (
      readEnvironmentServerConfigLoaded(threadRef.environmentId) &&
      !readEnvironmentSupportsSessionWatchdog(threadRef.environmentId)
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not continue failed session")),
          description: m(msg("Update this server to use automatic session recovery.")),
        }),
      );
      return false;
    }

    const flightKey = continueFlightKey(threadRef, expectedRunId);
    if (inFlightContinues.has(flightKey)) {
      return false;
    }
    inFlightContinues.add(flightKey);

    const result = await runWithFinally(
      () =>
        runContinue({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, expectedRunId },
        }),
      () => {
        inFlightContinues.delete(flightKey);
      },
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not continue failed session")),
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              m(msg("An error occurred.")),
          }),
        );
      }
      return false;
    }

    switch (result.value.outcome) {
      case "continued":
        return true;
      case "already_continued":
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: m(msg("Recovery already started")),
            description: m(msg("This failed run is already being continued.")),
          }),
        );
        return true;
      case "waiting_for_limit_reset":
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Usage limit not reset yet")),
            description: m(
              msg("Wait until the usage limit resets before continuing this session."),
            ),
          }),
        );
        return false;
      case "busy":
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Session is busy")),
            description: m(
              msg("Wait for the active run or pending request to finish before continuing."),
            ),
          }),
        );
        return false;
      case "not_eligible":
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Session cannot be continued")),
            description: m(msg("This failed run is no longer eligible for recovery.")),
          }),
        );
        return false;
    }
  };
}
