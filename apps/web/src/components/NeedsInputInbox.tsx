import {
  RegistryContext,
  useAtom,
  useAtomMount,
  useAtomSet,
  useAtomValue,
} from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  InboxIcon,
  MessageCircleQuestionIcon,
  MoonIcon,
  ShieldQuestionIcon,
  WifiOffIcon,
} from "lucide-react";
import { use, useState } from "react";

import { useClientSettings } from "../hooks/useSettings";
import { useThreadActions } from "../hooks/useThreadActions";
import { cn } from "../lib/utils";
import { inboxOpenAtom, needsInputAtom } from "../state/needsInput";
import type { InboxItem } from "../state/needsInput.logic";
import { sessionHasScope, environmentSession, useEnvironmentScope } from "../state/session";
import { environmentThreadDetails } from "../state/threads";
import { formatDateTimeTimestamp } from "../timestampFormat";
import { ThreadApprovalCard } from "./chat/ChildThreadApprovals";
import { InboxQuestion } from "./InboxQuestion";
import { Button } from "./ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "./ui/dialog";
import { useSidebar } from "./ui/sidebar";

export function InboxButton() {
  const gt = useGT();
  const count = useAtomValue(needsInputAtom, (state) => state.items.length);
  const setOpen = useAtomSet(inboxOpenAtom);
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <Button
      variant="ghost-muted"
      size="sm-touch"
      className="mt-1 w-full justify-start"
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        setOpen(true);
      }}
    >
      <InboxIcon aria-hidden />
      {gt("Needs input")}
      <span
        className={cn(
          "ms-auto rounded-full px-2 text-xs tabular-nums",
          count > 0 && "bg-primary text-primary-foreground",
        )}
      >
        {count}
      </span>
    </Button>
  );
}

function FailureDetails({ item }: { item: InboxItem }) {
  const gt = useGT();
  const registry = use(RegistryContext);
  const canRespond = useEnvironmentScope(item.environmentId, AuthOrchestrationOperateScope);
  const { settleThread } = useThreadActions();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const settle = async () => {
    if (
      !canRespond ||
      busy ||
      !registry.get(needsInputAtom).items.some((row) => row.key === item.key)
    )
      return;
    setBusy(true);
    const result = await settleThread({
      environmentId: item.environmentId,
      threadId: item.threadId,
    });
    setFailed(result._tag === "Failure");
    setBusy(false);
  };
  return (
    <>
      <p className="max-h-44 overflow-auto whitespace-pre-wrap text-sm select-text wrap-anywhere">
        {item.error ?? gt("Thread failed")}
      </p>
      {failed ? (
        <p role="alert" className="text-destructive-foreground">
          {gt("Failed to settle thread")}
        </p>
      ) : null}
      {canRespond ? (
        <Button variant="outline" size="sm-touch" disabled={busy} onClick={() => void settle()}>
          {gt("Settle thread")}
        </Button>
      ) : null}
    </>
  );
}

function RequestDetails({ item }: { item: InboxItem }) {
  const gt = useGT();
  const registry = use(RegistryContext);
  const thread = { environmentId: item.environmentId, threadId: item.threadId };
  const canRespond = useEnvironmentScope(item.environmentId, AuthOrchestrationOperateScope);
  const status = useAtomValue(environmentThreadDetails.statusAtom(thread));
  const error = useAtomValue(environmentThreadDetails.errorAtom(thread));
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread));
  const match = (row: { requestId: string }) => row.requestId === item.requestId;
  const isCurrent = () => {
    if (
      !registry.get(needsInputAtom).items.some((row) => row.key === item.key) ||
      registry.get(environmentThreadDetails.statusAtom(thread)) !== "live" ||
      !sessionHasScope(
        registry.get(environmentSession.sessionStateAtom(item.environmentId)),
        AuthOrchestrationOperateScope,
      )
    )
      return false;
    const current = registry.get(environmentThreadDetails.pendingRequestsAtom(thread));
    return item.kind === "approval"
      ? current?.approvals.find(match)?.responseCapability === "live"
      : !!current?.userInputs.some(
          (request) => match(request) && request.responseCapability !== "not_resumable",
        );
  };
  if (error)
    return (
      <p role="alert" className="text-sm text-destructive-foreground">
        {error}
      </p>
    );
  if (status !== "live" || !pending)
    return <p className="text-sm text-muted-foreground">{gt("Loading…")}</p>;
  const approval = pending.approvals.find(match);
  const question = pending.userInputs.find(match);
  if (item.kind === "approval" && approval?.responseCapability === "live") {
    return (
      <ThreadApprovalCard entry={{ thread, title: item.title, approval }} isCurrent={isCurrent} />
    );
  }
  if (item.kind === "input" && question && question.responseCapability !== "not_resumable") {
    return (
      <InboxQuestion
        request={question}
        thread={thread}
        canRespond={canRespond}
        isCurrent={isCurrent}
      />
    );
  }
  return (
    <p className="text-sm text-muted-foreground">
      {gt("Open the thread to check the current request.")}
    </p>
  );
}

const icons = {
  approval: ShieldQuestionIcon,
  input: MessageCircleQuestionIcon,
  failed: CircleAlertIcon,
};
const colors = {
  approval: "text-warning-foreground",
  input: "text-info-foreground",
  failed: "text-destructive-foreground",
};

function InboxContents({ openThread }: { openThread: (thread: ScopedThreadRef) => void }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { items, unavailable } = useAtomValue(needsInputAtom);
  const [filter, setFilter] = useState<InboxItem["kind"] | "all">("all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const labels = {
    all: gt("All", { $context: "all inbox items" }),
    approval: gt("Approval needed"),
    input: gt("Input needed"),
    failed: gt("Thread failed"),
  };
  const filters = {
    all: labels.all,
    approval: gt("Approval", { $context: "thread status: needs approval" }),
    input: gt("Input", { $context: "thread status: needs user input" }),
    failed: gt("Failed", { $context: "thread status" }),
  };
  const visible = filter === "all" ? items : items.filter((item) => item.kind === filter);
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center">
          <InboxIcon aria-hidden className="me-2 size-5" />
          {gt("Needs input")}
          <span className="ms-2 text-muted-foreground tabular-nums">{items.length}</span>
        </DialogTitle>
        <DialogDescription className="flex items-center">
          <MoonIcon className="me-1.5 size-3.5 shrink-0" aria-hidden />
          {gt("Alerts are muted before 10 AM local time.")}
        </DialogDescription>
      </DialogHeader>
      <div className="grid grid-cols-4 gap-1 border-b px-3 pb-3 sm:px-6">
        {(["all", "approval", "input", "failed"] as const).map((kind) => (
          <button
            type="button"
            key={kind}
            aria-pressed={filter === kind}
            className="min-h-11 rounded-lg px-1 text-xs font-medium text-muted-foreground wrap-anywhere hover:bg-accent aria-pressed:bg-secondary aria-pressed:text-foreground sm:min-h-8"
            onClick={() => {
              setExpanded(null);
              setFilter(kind);
            }}
          >
            {filters[kind]}{" "}
            <span className="ms-1 tabular-nums">
              {kind === "all" ? items.length : items.filter((row) => row.kind === kind).length}
            </span>
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-safe sm:px-4">
        {unavailable.length > 0 ? (
          <p className="mx-2 flex items-start gap-2 py-3 text-xs text-muted-foreground wrap-anywhere">
            <WifiOffIcon aria-hidden className="size-4 shrink-0" />
            {gt("Waiting for a connection to {names}", { names: unavailable.join(", ") })}
          </p>
        ) : null}
        {visible.length === 0 ? (
          <div className="flex min-h-48 flex-col items-center justify-center gap-3 px-4 text-center text-sm text-muted-foreground">
            {unavailable.length === 0 ? (
              <CircleCheckIcon className="size-7 text-success-foreground" aria-hidden />
            ) : null}
            {gt("No matching threads on connected machines.")}
          </div>
        ) : null}
        <ul className="divide-y divide-border">
          {visible.map((item) => {
            const Icon = icons[item.kind];
            const active = expanded === item.key;
            const iso = new Date(item.time).toISOString();
            return (
              <li key={item.key} className="py-1">
                <button
                  type="button"
                  className="flex w-full items-center gap-3 rounded-lg p-3 text-start hover:bg-accent/60 aria-expanded:bg-accent/60"
                  aria-expanded={active}
                  onClick={() => setExpanded(active ? null : item.key)}
                >
                  <Icon aria-hidden className={cn("size-5 shrink-0", colors[item.kind])} />
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span
                      className={cn("text-sm font-medium", active ? "wrap-anywhere" : "truncate")}
                    >
                      {item.title}
                    </span>
                    <span
                      className={cn(
                        "text-xs text-muted-foreground",
                        active ? "wrap-anywhere" : "truncate",
                      )}
                    >
                      {item.environmentLabel}
                      {item.projectTitle ? <span> · {item.projectTitle}</span> : null}
                    </span>
                    <span className="flex flex-wrap items-center justify-between gap-x-2 text-xs">
                      <span className={colors[item.kind]}>{labels[item.kind]}</span>
                      <time className="text-muted-foreground" dateTime={iso}>
                        {formatDateTimeTimestamp(iso, timestampFormat)}
                      </time>
                    </span>
                  </span>
                  <ChevronDownIcon
                    aria-hidden
                    className={cn("size-4 shrink-0 text-muted-foreground", active && "rotate-180")}
                  />
                </button>
                {active ? (
                  <div className="space-y-3 px-3 py-4">
                    {item.kind === "failed" ? (
                      <FailureDetails item={item} />
                    ) : (
                      <RequestDetails item={item} />
                    )}
                    <Button
                      variant="ghost-muted"
                      size="sm-touch"
                      onClick={() =>
                        openThread({ environmentId: item.environmentId, threadId: item.threadId })
                      }
                    >
                      {gt("Open thread")}
                      <ArrowUpRightIcon aria-hidden />
                    </Button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    </>
  );
}

export function NeedsInputInbox() {
  const [open, setOpen] = useAtom(inboxOpenAtom);
  useAtomMount(needsInputAtom);
  const router = useRouter();
  const openThread = (thread: ScopedThreadRef) => {
    setOpen(false);
    void router.navigate({ to: "/$environmentId/$threadId", params: thread });
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPopup className="h-[min(85dvh,42rem)] overflow-hidden sm:max-w-xl">
        {open ? <InboxContents openThread={openThread} /> : null}
      </DialogPopup>
    </Dialog>
  );
}
