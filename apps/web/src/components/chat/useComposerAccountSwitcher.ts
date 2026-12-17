import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScopedThreadRef,
  ServerProvider,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useMessages } from "gt-react";
import { useState } from "react";

import {
  deriveEffectiveComposerModelState,
  type DraftId,
  useComposerDraftModelState,
} from "../../composerDraftStore";
import { useNowAfter } from "../../hooks/useDeadline";
import { draftModelSelectionApplies } from "../../lib/chatThreadActions";
import { NO_PROVIDER_MODEL_SELECTION, providerInstanceEntriesFor } from "../../providerInstances";
import { resolveComposerProviderSelection } from "../ChatView.logic";
import {
  nextAccountQuotaResetMs,
  resolveAccountSwitcherState,
  type AccountSwitcherState,
} from "./accountSwitcher.logic";
import type { AccountSwitchDialogRequest } from "./ComposerAccountSwitcher";

export function useComposerAccountSwitcher(input: {
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly activeProjectId: ProjectId | null;
  readonly threadRef: ScopedThreadRef | DraftId;
  readonly threadModelSelection: ModelSelection | null | undefined;
  readonly projectModelSelection: ModelSelection | null | undefined;
  readonly threadStarted: boolean;
  readonly hasStartedSession: boolean;
  readonly candidateInstanceIds: ReadonlyArray<ProviderInstanceId | null | undefined>;
  readonly lockedProvider: ProviderDriverKind | null;
  readonly lockedInstanceId: ProviderInstanceId | null | undefined;
  readonly supportsProviderSwitchingViaHandoff: boolean;
  readonly currentProviderInstanceId: ProviderInstanceId | null;
  readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null;
  readonly canOperateThread: boolean;
  readonly hasActiveRun: boolean;
  readonly hasQueuedRuns: boolean;
  readonly isEditingQueuedMessage: boolean;
  readonly isSendBusy: boolean;
  readonly hasPendingRequests: boolean;
}): {
  readonly state: AccountSwitcherState;
  readonly dialogRequest: AccountSwitchDialogRequest | null;
  readonly openForAccount: (instanceId: ProviderInstanceId) => void;
  readonly openFromUsageLimitBanner: () => void;
  readonly closeDialog: () => void;
} {
  const messages = useMessages();
  const draftModelState = useComposerDraftModelState(input.threadRef);
  const threadKey =
    typeof input.threadRef === "string" ? input.threadRef : scopedThreadKey(input.threadRef);
  const [clockAnchorMs, setClockAnchorMs] = useState(() => Date.now());
  const [dialogState, setDialogState] = useState<{
    readonly threadKey: string;
    readonly request: AccountSwitchDialogRequest;
  } | null>(null);
  const dialogRequest = dialogState?.threadKey === threadKey ? dialogState.request : null;

  const providerInstanceEntries = providerInstanceEntriesFor(
    input.providerStatuses,
    input.settings,
    input.activeProjectId,
  );
  const nextResetMs = nextAccountQuotaResetMs(providerInstanceEntries, clockAnchorMs);
  const now = useNowAfter(nextResetMs);
  if (now !== clockAnchorMs) {
    setClockAnchorMs(now);
  }

  const selection = resolveComposerProviderSelection({
    entries: providerInstanceEntries,
    candidateInstanceIds: [
      draftModelSelectionApplies(draftModelState, input.threadStarted)
        ? draftModelState.activeProvider
        : null,
      ...input.candidateInstanceIds,
    ],
    lockedProvider: input.lockedProvider,
    lockedInstanceId: input.lockedInstanceId,
  });
  const selectedInstanceId =
    selection.selectedProviderEntry?.instanceId ?? NO_PROVIDER_MODEL_SELECTION.instanceId;
  const selectedProvider: ProviderDriverKind =
    selection.selectedProviderEntry?.driverKind ?? selection.requestedDriverKind;
  const modelState = deriveEffectiveComposerModelState({
    draft: draftModelState,
    threadStarted: input.threadStarted,
    providers: input.providerStatuses,
    selectedProvider,
    selectedInstanceId,
    requestedInstanceId: selection.requestedInstanceId,
    threadModelSelection: input.threadModelSelection,
    projectModelSelection: input.projectModelSelection,
    settings: input.settings,
  });

  const state = resolveAccountSwitcherState(
    {
      providerInstanceEntries,
      selectedInstanceId,
      selectedModel: modelState.selectedModel,
      currentModelOptions: modelState.modelOptions?.[selectedInstanceId],
      settings: input.settings,
      multipleModelSelections: input.multipleModelSelections,
      lockedProvider: input.lockedProvider,
      lockedContinuationGroupKey: selection.lockedContinuationGroupKey,
      hasStartedSession: input.hasStartedSession,
      supportsProviderSwitchingViaHandoff: input.supportsProviderSwitchingViaHandoff,
      currentModelSelection: input.threadModelSelection ?? null,
      currentProviderInstanceId: input.currentProviderInstanceId,
      canOperateThread: input.canOperateThread,
      hasActiveRun: input.hasActiveRun,
      hasQueuedRuns: input.hasQueuedRuns,
      isEditingQueuedMessage: input.isEditingQueuedMessage,
      isSendBusy: input.isSendBusy,
      hasPendingRequests: input.hasPendingRequests,
      now,
    },
    messages,
  );

  const openForAccount = (instanceId: ProviderInstanceId) => {
    setDialogState({
      threadKey,
      request: {
        candidateInstanceIds: [instanceId],
        initialInstanceId: instanceId,
      },
    });
  };

  const openFromUsageLimitBanner = () => {
    const targets = state.availableBannerTargets;
    const first = targets[0];
    if (!first) return;
    setDialogState({
      threadKey,
      request: {
        candidateInstanceIds: targets.map((candidate) => candidate.entry.instanceId),
        initialInstanceId: first.entry.instanceId,
      },
    });
  };

  const closeDialog = () => {
    setDialogState(null);
  };

  return {
    state,
    dialogRequest,
    openForAccount,
    openFromUsageLimitBanner,
    closeDialog,
  };
}
