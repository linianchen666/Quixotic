import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { orchestrationEnvironment } from "../state/orchestration";
import { useAtomCommand } from "../state/use-atom-command";

export function useHibernateThread() {
  const runHibernate = useAtomCommand(orchestrationEnvironment.hibernateThread);

  const hibernateThread = async (threadRef: ScopedThreadRef) => {
    const result = await runHibernate({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Failed to hibernate session")),
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              m(msg("An error occurred.")),
          }),
        );
      }
      return result;
    }

    switch (result.value.outcome) {
      case "hibernated":
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: m(msg("Session hibernated")),
            description: m(
              msg(
                "Released the idle provider process. Your next message will restore context automatically.",
              ),
            ),
          }),
        );
        break;
      case "unloaded":
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: m(msg("Session unloaded")),
            description: m(
              msg(
                "Unloaded this thread from its shared provider session while keeping other active threads running.",
              ),
            ),
          }),
        );
        break;
      case "already_hibernated":
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: m(msg("Session already hibernated")),
            description: m(msg("No active provider process is running for this thread.")),
          }),
        );
        break;
      case "busy":
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Session is busy")),
            description: m(
              msg(
                "Wait for the current turn, pending request, or background task to finish before hibernating.",
              ),
            ),
          }),
        );
        break;
    }

    return result;
  };

  return { hibernateThread };
}
