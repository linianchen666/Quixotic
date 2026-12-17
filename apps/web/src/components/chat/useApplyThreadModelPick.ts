import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ModelSelection } from "@t3tools/contracts";
import { useContext } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Sets an existing thread's composer pick on the thread, so any next turn runs on it. */
export function useApplyThreadModelPick() {
  const registry = useContext(RegistryContext);
  const setModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    label: "change model",
  });
  return async (target: ComposerThreadTarget) => {
    if (typeof target === "string") return;
    const store = useComposerDraftStore.getState();
    const draft = store.draftsByThreadKey[scopedThreadKey(target)];
    if (!draft?.modelSelectionExplicit || !draft.activeProvider) return;
    const pick = draft.modelSelectionByProvider[draft.activeProvider];
    const thread = registry.get(environmentThreadShells.threadShellAtom(target));
    if (!pick || !thread || store.draftThreadsByThreadKey[scopedThreadKey(target)]) return;
    // Another instance replaces the live session, which may hold an open question; that pick
    // still waits for a sent message.
    if (pick.instanceId !== thread.modelSelection.instanceId) return;
    const result = await setModelSelection({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, modelSelection: pick },
    });
    if (result._tag === "Success") {
      useComposerDraftStore.getState().releaseModelSelection(target, pick);
    } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not apply model selection")),
          description: m(
            msg("This model pick was not saved. {detail}", {
              detail: thrownErrorMessage(error, m) ?? m(msg("Try again.")),
            }),
          ),
        }),
      );
    }
  };
}

/**
 * Persists a user-confirmed account switch onto an existing server thread via the
 * standard `thread.model-selection.set` channel without sending a turn or altering
 * global defaults.
 */
export function useSwitchThreadAccount() {
  const registry = useContext(RegistryContext);
  const setModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    label: "switch account",
  });
  return async (
    target: ComposerThreadTarget,
    nextModelSelection: ModelSelection,
  ): Promise<boolean> => {
    if (typeof target === "string") return false;
    const store = useComposerDraftStore.getState();
    const threadKey = scopedThreadKey(target);
    const thread = registry.get(environmentThreadShells.threadShellAtom(target));
    if (!thread || store.draftThreadsByThreadKey[threadKey]) return false;
    const previousDraft = store.draftsByThreadKey[threadKey];
    const previousPick =
      previousDraft?.modelSelectionExplicit && previousDraft.activeProvider
        ? (previousDraft.modelSelectionByProvider[previousDraft.activeProvider] ?? null)
        : null;
    store.setModelSelection(target, nextModelSelection, {
      explicit: true,
      replaceOptions: true,
    });
    const writtenPick =
      useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.modelSelectionByProvider[
        nextModelSelection.instanceId
      ];
    const result = await setModelSelection({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, modelSelection: nextModelSelection },
    });
    if (result._tag === "Success") {
      const latestThread = registry.get(environmentThreadShells.threadShellAtom(target));
      // Keep the draft override until the projected runtime catches up to the new instance
      // so the composer never flickers back to the old account.
      const runtimeMatches =
        latestThread?.runtime == null ||
        latestThread.runtime.providerInstanceId === nextModelSelection.instanceId;
      if (runtimeMatches && writtenPick) {
        useComposerDraftStore.getState().releaseModelSelection(target, writtenPick);
      }
      return true;
    }
    if (writtenPick) {
      useComposerDraftStore.getState().releaseModelSelection(target, writtenPick);
      if (previousPick) {
        useComposerDraftStore.getState().setModelSelection(target, previousPick, {
          explicit: true,
          replaceOptions: true,
        });
      }
    }
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not switch account")),
          description: m(
            msg("This account switch was not saved. {detail}", {
              detail: thrownErrorMessage(error, m) ?? m(msg("Try again.")),
            }),
          ),
        }),
      );
    }
    return false;
  };
}
