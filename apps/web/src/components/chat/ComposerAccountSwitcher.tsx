import type { ModelSelection, ProviderInstanceId } from "@t3tools/contracts";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, Var, useGT, useMessages } from "gt-react";
import { CheckIcon, UserRoundIcon } from "lucide-react";
import { memo, useState } from "react";

import { cn } from "~/lib/utils";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { type AccountSwitcherCandidate, type AccountSwitcherState } from "./accountSwitcher.logic";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";

export interface AccountSwitchDialogRequest {
  readonly candidateInstanceIds: readonly ProviderInstanceId[];
  readonly initialInstanceId: ProviderInstanceId;
}

function AccountDot({
  accentColor,
  size = "sm",
}: {
  readonly accentColor: string | undefined;
  readonly size?: ComposerControlSize;
}) {
  if (!accentColor) {
    return <ComposerControlIcon icon={UserRoundIcon} size={size} />;
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block shrink-0 rounded-full ring-1 ring-border/70",
        size === "xs" ? "size-2" : "size-2.5",
      )}
      style={{ backgroundColor: accentColor }}
    />
  );
}

function quotaToneClassName(remaining: number, isExhausted: boolean): string {
  if (isExhausted || remaining <= 0) return "text-destructive";
  if (remaining <= 20) return "text-warning-foreground";
  return "text-muted-foreground";
}

function AccountQuotaLines({
  candidate,
  now,
}: {
  readonly candidate: AccountSwitcherCandidate;
  readonly now: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  if (candidate.quota.windows.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
      {candidate.quota.windows.map((window) => {
        const remaining = remainingPercent(window);
        const exhausted = remaining <= 0;
        const resetsIn = exhausted ? formatResetsIn(window, now, messages) : null;
        return (
          <span
            key={window.id}
            className={cn("tabular-nums", quotaToneClassName(remaining, exhausted))}
          >
            {resetsIn
              ? gt("{label}: {remaining}% left ({resetsIn})", {
                  label: window.label,
                  remaining,
                  resetsIn,
                })
              : gt("{label}: {remaining}% left", {
                  label: window.label,
                  remaining,
                })}
          </span>
        );
      })}
    </div>
  );
}

export function ComposerAccountList(props: {
  readonly state: AccountSwitcherState;
  readonly onRequestSwitch: (instanceId: ProviderInstanceId) => void;
  readonly onOpenModelPicker: () => void;
  readonly onCloseMenu?: () => void;
}) {
  const gt = useGT();
  const { state, onRequestSwitch, onOpenModelPicker, onCloseMenu } = props;

  return (
    <div data-composer-account-list className="flex w-72 max-w-full flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2 px-1">
        <span className="font-medium text-muted-foreground text-xs">
          <T>Accounts</T>
        </span>
        {state.currentModelName ? (
          <span className="truncate text-muted-foreground text-xs">
            {gt("For {model}", { model: state.currentModelName })}
          </span>
        ) : null}
      </div>

      {state.sessionBlockReason ? (
        <div
          data-composer-account-block-reason
          className="rounded-md bg-muted/60 px-2 py-1.5 text-muted-foreground text-xs leading-snug"
        >
          {state.sessionBlockReason}
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        {state.accounts.map((candidate) => {
          const subtitleParts = [candidate.email, candidate.authLabel].filter(
            (part): part is string =>
              part !== null &&
              part.length > 0 &&
              part.toLowerCase() !== candidate.entry.displayName.toLowerCase(),
          );
          const subtitle = subtitleParts.join(" · ");
          const rowHeader = (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <AccountDot accentColor={candidate.entry.accentColor} size="sm" />
                  <span className="truncate font-medium text-foreground text-xs">
                    {candidate.entry.displayName}
                  </span>
                  {candidate.isPotentiallyMetered ? (
                    <Badge variant="warning" size="sm">
                      <T>Pay-as-you-go</T>
                    </Badge>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {candidate.isCurrent ? (
                    <span className="inline-flex items-center gap-1 text-muted-foreground text-xs">
                      <CheckIcon aria-hidden="true" className="size-3.5" />
                      <T>Current</T>
                    </span>
                  ) : null}
                </div>
              </div>
              {subtitle ? (
                <div className="mt-0.5 truncate text-muted-foreground text-xs">{subtitle}</div>
              ) : null}
              <AccountQuotaLines candidate={candidate} now={state.now} />
            </>
          );

          if (candidate.switchability.kind === "switchable") {
            return (
              <button
                key={candidate.entry.instanceId}
                type="button"
                data-account-option={candidate.entry.instanceId}
                className="w-full cursor-pointer rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                onClick={() => {
                  onCloseMenu?.();
                  onRequestSwitch(candidate.entry.instanceId);
                }}
              >
                {rowHeader}
              </button>
            );
          }

          if (candidate.switchability.kind === "current") {
            return (
              <div
                key={candidate.entry.instanceId}
                data-account-option={candidate.entry.instanceId}
                data-account-current="true"
                className="rounded-md bg-accent/50 px-2 py-1.5"
              >
                {rowHeader}
              </div>
            );
          }

          if (candidate.switchability.kind === "unsupported_model") {
            return (
              <div
                key={candidate.entry.instanceId}
                data-account-option={candidate.entry.instanceId}
                data-account-unsupported-model="true"
                className="rounded-md px-2 py-1.5 opacity-85"
              >
                {rowHeader}
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-muted-foreground">{candidate.switchability.reason}</span>
                  <InlineButton
                    onClick={() => {
                      onCloseMenu?.();
                      onOpenModelPicker();
                    }}
                  >
                    <T>Choose model</T>
                  </InlineButton>
                </div>
              </div>
            );
          }

          return (
            <div
              key={candidate.entry.instanceId}
              data-account-option={candidate.entry.instanceId}
              data-account-disabled="true"
              className="rounded-md px-2 py-1.5 opacity-60"
            >
              {rowHeader}
              {!state.sessionBlockReason ? (
                <div className="mt-1 text-muted-foreground text-xs">
                  {candidate.switchability.reason}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const ComposerAccountSwitcher = memo(function ComposerAccountSwitcher(props: {
  readonly state: AccountSwitcherState;
  readonly size?: ComposerControlSize;
  readonly hidden?: boolean;
  readonly disabled?: boolean;
  readonly onRequestSwitch: (instanceId: ProviderInstanceId) => void;
  readonly onOpenModelPicker: () => void;
}) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const size = props.size ?? "sm";
  const activeAccount = props.state.activeAccount;

  if (!props.state.visible || !activeAccount) return null;

  const remaining = activeAccount.quota.limitingRemainingPercent;
  const tooltipText =
    remaining !== null && props.state.currentModelName
      ? gt("Account: {account} ({remaining}% left for {model})", {
          account: activeAccount.entry.displayName,
          remaining,
          model: props.state.currentModelName,
        })
      : remaining !== null
        ? gt("Account: {account} ({remaining}% left)", {
            account: activeAccount.entry.displayName,
            remaining,
          })
        : gt("Account: {account}", { account: activeAccount.entry.displayName });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <ComposerControl
                  size={size}
                  disabled={props.disabled}
                  data-composer-account-switcher="true"
                  className="max-w-44 ps-1.5"
                  aria-label={tooltipText}
                />
              }
            />
          }
        >
          <AccountDot accentColor={activeAccount.entry.accentColor} size={size} />
          <span data-composer-control-label className="max-w-28 truncate">
            {activeAccount.entry.displayName}
          </span>
          {remaining !== null ? (
            <span
              data-composer-account-quota
              className={cn(
                "shrink-0 tabular-nums",
                quotaToneClassName(remaining, activeAccount.quota.isExhausted),
              )}
            >
              {gt("{remaining}%", { remaining })}
            </span>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup side="top">{tooltipText}</TooltipPopup>
      </Tooltip>
      <PopoverPopup
        align="start"
        side="top"
        padding="compact"
        touchBackdrop
        {...composerFloatingLayerProps}
      >
        <ComposerAccountList
          state={props.state}
          onRequestSwitch={props.onRequestSwitch}
          onOpenModelPicker={props.onOpenModelPicker}
          onCloseMenu={() => setOpen(false)}
        />
      </PopoverPopup>
    </Popover>
  );
});

export function AccountSwitchConfirmDialog(props: {
  readonly request: AccountSwitchDialogRequest | null;
  readonly state: AccountSwitcherState;
  readonly threadStarted: boolean;
  readonly onClose: () => void;
  readonly onConfirm: (modelSelection: ModelSelection) => Promise<boolean>;
}) {
  const gt = useGT();
  const [selectedInstanceId, setSelectedInstanceId] = useState<ProviderInstanceId | null>(null);
  const [isSwitching, setIsSwitching] = useState(false);

  const candidates = props.request
    ? props.request.candidateInstanceIds
        .map((id) => props.state.accounts.find((account) => account.entry.instanceId === id))
        .filter((account): account is AccountSwitcherCandidate => account !== undefined)
    : [];

  const activeSelectionId =
    selectedInstanceId !== null &&
    candidates.some((candidate) => candidate.entry.instanceId === selectedInstanceId)
      ? selectedInstanceId
      : (props.request?.initialInstanceId ?? candidates[0]?.entry.instanceId ?? null);

  const selectedCandidate =
    candidates.find((candidate) => candidate.entry.instanceId === activeSelectionId) ?? null;

  const switchableTarget =
    selectedCandidate?.switchability.kind === "switchable" ? selectedCandidate.switchability : null;

  const canConfirm =
    !isSwitching && switchableTarget !== null && props.state.sessionBlockReason === null;

  const handleConfirm = async () => {
    if (!switchableTarget || isSwitching) return;
    setIsSwitching(true);
    const switched = await props.onConfirm(switchableTarget.modelSelection);
    setIsSwitching(false);
    if (switched) {
      setSelectedInstanceId(null);
      props.onClose();
    }
  };

  return (
    <AlertDialog
      open={props.request !== null}
      onOpenChange={(open) => {
        if (!open && !isSwitching) {
          setSelectedInstanceId(null);
          props.onClose();
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Switch account for this conversation?</T>
          </AlertDialogTitle>
          <AlertDialogDescription render={<div className="flex flex-col gap-3" />}>
            {candidates.length > 1 ? (
              <div
                role="radiogroup"
                aria-label={gt("Available accounts")}
                className="flex flex-col gap-1.5"
              >
                {candidates.map((candidate) => {
                  const checked = candidate.entry.instanceId === activeSelectionId;
                  const disabled = candidate.switchability.kind !== "switchable";
                  return (
                    <button
                      key={candidate.entry.instanceId}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      disabled={disabled || isSwitching}
                      data-account-confirm-choice={candidate.entry.instanceId}
                      className={cn(
                        "w-full rounded-md border px-3 py-2 text-left transition-colors",
                        checked
                          ? "border-ring bg-accent/60"
                          : "border-border/70 hover:bg-accent/40",
                        disabled && "cursor-not-allowed opacity-60",
                      )}
                      onClick={() => setSelectedInstanceId(candidate.entry.instanceId)}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <AccountDot accentColor={candidate.entry.accentColor} size="sm" />
                          <span className="truncate font-medium text-foreground text-sm">
                            {candidate.entry.displayName}
                          </span>
                          {candidate.isPotentiallyMetered ? (
                            <Badge variant="warning" size="sm">
                              <T>Pay-as-you-go</T>
                            </Badge>
                          ) : null}
                        </div>
                        {checked ? (
                          <CheckIcon
                            aria-hidden="true"
                            className="size-4 shrink-0 text-foreground"
                          />
                        ) : null}
                      </div>
                      <AccountQuotaLines candidate={candidate} now={props.state.now} />
                    </button>
                  );
                })}
              </div>
            ) : selectedCandidate ? (
              <div className="rounded-md border border-border/70 bg-muted/40 px-3 py-2">
                <div className="flex items-center gap-1.5">
                  <AccountDot accentColor={selectedCandidate.entry.accentColor} size="sm" />
                  <span className="font-medium text-foreground text-sm">
                    {selectedCandidate.entry.displayName}
                  </span>
                  {selectedCandidate.isPotentiallyMetered ? (
                    <Badge variant="warning" size="sm">
                      <T>Pay-as-you-go</T>
                    </Badge>
                  ) : null}
                </div>
                {selectedCandidate.authLabel ? (
                  <div className="mt-0.5 text-muted-foreground text-xs">
                    {selectedCandidate.authLabel}
                  </div>
                ) : null}
                <AccountQuotaLines candidate={selectedCandidate} now={props.state.now} />
              </div>
            ) : null}

            {switchableTarget ? (
              <div className="text-foreground text-xs">
                <T>
                  Model: <Var>{switchableTarget.targetModelName}</Var>
                </T>
                {switchableTarget.droppedOptions ? (
                  <span className="mt-0.5 block text-muted-foreground">
                    <T>Unsupported model options for this account will use its defaults.</T>
                  </span>
                ) : null}
              </div>
            ) : null}

            {selectedCandidate ? (
              <p className="text-sm leading-relaxed">
                {props.threadStarted ? (
                  <T>
                    The next message will hand off this conversation to{" "}
                    <Var>{selectedCandidate.entry.displayName}</Var>. This applies only to future
                    messages in this thread. Nothing will be resent automatically, and your global
                    sign-in will not change.
                  </T>
                ) : (
                  <T>
                    Future messages in this conversation will use{" "}
                    <Var>{selectedCandidate.entry.displayName}</Var>. Nothing will be sent
                    automatically, and your global sign-in and other threads will not change.
                  </T>
                )}
              </p>
            ) : null}

            {selectedCandidate ? (
              selectedCandidate.isPotentiallyMetered ? (
                <div
                  data-account-billing-warning="metered"
                  className="rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-foreground text-xs leading-relaxed"
                >
                  <T>
                    Billing notice: <Var>{selectedCandidate.entry.displayName}</Var> uses{" "}
                    <Var>{selectedCandidate.authLabel ?? gt("API or custom endpoint billing")}</Var>{" "}
                    and may charge per use (pay-as-you-go).
                  </T>
                </div>
              ) : (
                <p
                  data-account-billing-warning="general"
                  className="text-muted-foreground text-xs leading-relaxed"
                >
                  <T>
                    Future turns will count against <Var>{selectedCandidate.entry.displayName}</Var>{" "}
                    and may incur pay-as-you-go charges depending on that account&apos;s billing
                    plan.
                  </T>
                </p>
              )
            ) : null}

            {props.state.sessionBlockReason ? (
              <div className="rounded-md bg-destructive/10 px-3 py-2 text-destructive text-xs">
                {props.state.sessionBlockReason}
              </div>
            ) : selectedCandidate &&
              selectedCandidate.switchability.kind !== "switchable" &&
              selectedCandidate.switchability.kind !== "current" ? (
              <div className="rounded-md bg-destructive/10 px-3 py-2 text-destructive text-xs">
                {selectedCandidate.switchability.reason}
              </div>
            ) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" size="sm" disabled={isSwitching} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button size="sm" disabled={!canConfirm} onClick={() => void handleConfirm()}>
            {isSwitching ? gt("Switching...") : gt("Switch account")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
