import { threadKey } from "@t3tools/client-runtime/state/entities";
import type {
  EnvironmentId,
  OrchestrationLifecycleEvent,
  OrchestrationLifecycleStreamItem,
  OrchestrationV2ShellSnapshot,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface InboxItem extends ScopedThreadRef {
  readonly key: string;
  readonly environmentLabel: string;
  readonly projectId: ProjectId | null;
  readonly projectTitle: string | null;
  readonly title: string;
  readonly kind: "approval" | "input" | "failed";
  readonly requestId: RuntimeRequestId | null;
  readonly runId: RunId | null;
  readonly time: number;
  readonly error: string | null;
}

export const INBOX_ALL_FILTER = "all" as const;
export const INBOX_NO_PROJECT_FILTER = "none" as const;

export type InboxEnvironmentFilter = EnvironmentId | typeof INBOX_ALL_FILTER;
export type InboxProjectFilter =
  | typeof INBOX_ALL_FILTER
  | typeof INBOX_NO_PROJECT_FILTER
  | `project:${string}`;
export type InboxStatusFilter = InboxItem["kind"] | typeof INBOX_ALL_FILTER;

export interface InboxMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly available: boolean;
}

export interface InboxProjectOption {
  readonly value: Exclude<InboxProjectFilter, typeof INBOX_ALL_FILTER>;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly title: string | null;
  readonly label: string;
}

export interface InboxFilters {
  readonly environment: InboxEnvironmentFilter;
  readonly project: InboxProjectFilter;
  readonly status: InboxStatusFilter;
}

export interface FilteredInboxResult {
  readonly effectiveEnvironment: InboxEnvironmentFilter;
  readonly effectiveProject: InboxProjectFilter;
  readonly projectOptions: ReadonlyArray<InboxProjectOption>;
  readonly scopedItems: ReadonlyArray<InboxItem>;
  readonly visibleItems: ReadonlyArray<InboxItem>;
  readonly counts: Readonly<Record<InboxStatusFilter, number>>;
  readonly unavailable: ReadonlyArray<string>;
}

export function inboxProjectFilterValue(
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
): Exclude<InboxProjectFilter, typeof INBOX_ALL_FILTER> {
  if (projectId === null) return INBOX_NO_PROJECT_FILTER;
  return `project:${JSON.stringify([environmentId, projectId])}`;
}

export function buildInboxProjectOptions(
  items: ReadonlyArray<InboxItem>,
  environmentFilter: InboxEnvironmentFilter,
): InboxProjectOption[] {
  const projects = new Map<
    Exclude<InboxProjectFilter, typeof INBOX_ALL_FILTER | typeof INBOX_NO_PROJECT_FILTER>,
    {
      environmentId: EnvironmentId;
      environmentLabel: string;
      projectId: ProjectId;
      title: string;
    }
  >();
  let hasNoProject = false;
  for (const item of items) {
    if (environmentFilter !== INBOX_ALL_FILTER && item.environmentId !== environmentFilter) {
      continue;
    }
    if (item.projectId === null || item.projectTitle === null) {
      hasNoProject = true;
      continue;
    }
    const value = inboxProjectFilterValue(item.environmentId, item.projectId);
    if (value === INBOX_NO_PROJECT_FILTER || projects.has(value)) continue;
    projects.set(value, {
      environmentId: item.environmentId,
      environmentLabel: item.environmentLabel,
      projectId: item.projectId,
      title: item.projectTitle,
    });
  }

  const titleCounts = new Map<string, number>();
  const titleEnvCounts = new Map<string, number>();
  for (const entry of projects.values()) {
    titleCounts.set(entry.title, (titleCounts.get(entry.title) ?? 0) + 1);
    const titleEnvKey = `${entry.environmentId}\0${entry.title}`;
    titleEnvCounts.set(titleEnvKey, (titleEnvCounts.get(titleEnvKey) ?? 0) + 1);
  }

  const options: InboxProjectOption[] = [];
  for (const [value, entry] of projects) {
    const sameTitleCount = titleCounts.get(entry.title) ?? 0;
    const sameTitleInEnvCount = titleEnvCounts.get(`${entry.environmentId}\0${entry.title}`) ?? 0;
    let label = entry.title;
    if (sameTitleCount > 1) {
      if (sameTitleInEnvCount > 1) {
        label =
          sameTitleCount > sameTitleInEnvCount
            ? `${entry.title} · ${entry.environmentLabel} · ${entry.projectId}`
            : `${entry.title} · ${entry.projectId}`;
      } else {
        label = `${entry.title} · ${entry.environmentLabel}`;
      }
    }
    options.push({
      value,
      environmentId: entry.environmentId,
      projectId: entry.projectId,
      title: entry.title,
      label,
    });
  }

  options.sort(
    (left, right) => left.label.localeCompare(right.label) || left.value.localeCompare(right.value),
  );
  if (hasNoProject) {
    options.push({
      value: INBOX_NO_PROJECT_FILTER,
      environmentId: null,
      projectId: null,
      title: null,
      label: "",
    });
  }
  return options;
}

export function filterInboxItems(
  items: ReadonlyArray<InboxItem>,
  machines: ReadonlyArray<InboxMachine>,
  filters: InboxFilters,
): FilteredInboxResult {
  const effectiveEnvironment: InboxEnvironmentFilter =
    filters.environment !== INBOX_ALL_FILTER &&
    machines.some((machine) => machine.environmentId === filters.environment)
      ? filters.environment
      : INBOX_ALL_FILTER;

  const environmentItems =
    effectiveEnvironment === INBOX_ALL_FILTER
      ? items
      : items.filter((item) => item.environmentId === effectiveEnvironment);

  const projectOptions = buildInboxProjectOptions(environmentItems, INBOX_ALL_FILTER);

  const effectiveProject: InboxProjectFilter =
    filters.project !== INBOX_ALL_FILTER &&
    projectOptions.some((option) => option.value === filters.project)
      ? filters.project
      : INBOX_ALL_FILTER;

  const scopedItems =
    effectiveProject === INBOX_ALL_FILTER
      ? environmentItems
      : effectiveProject === INBOX_NO_PROJECT_FILTER
        ? environmentItems.filter((item) => item.projectId === null)
        : environmentItems.filter(
            (item) =>
              inboxProjectFilterValue(item.environmentId, item.projectId) === effectiveProject,
          );

  let approval = 0;
  let input = 0;
  let failed = 0;
  for (const item of scopedItems) {
    if (item.kind === "approval") approval += 1;
    else if (item.kind === "input") input += 1;
    else failed += 1;
  }

  const visibleItems =
    filters.status === INBOX_ALL_FILTER
      ? scopedItems
      : scopedItems.filter((item) => item.kind === filters.status);

  const unavailable = machines
    .filter(
      (machine) =>
        !machine.available &&
        (effectiveEnvironment === INBOX_ALL_FILTER ||
          machine.environmentId === effectiveEnvironment),
    )
    .map((machine) => machine.label);

  return {
    effectiveEnvironment,
    effectiveProject,
    projectOptions,
    scopedItems,
    visibleItems,
    counts: {
      all: scopedItems.length,
      approval,
      input,
      failed,
    },
    unavailable,
  };
}

export type InboxEvents = ReadonlyArray<OrchestrationLifecycleEvent>;

// The shell and lifecycle feed share an application sequence, but travel on different
// streams. Keep a short tail for pushes that beat their shell delta, never a second history.
export function collectInboxEvents(
  events: InboxEvents,
  item: OrchestrationLifecycleStreamItem,
): InboxEvents {
  if (item.kind === "ready") return [];
  if ((events.at(-1)?.sequence ?? -1) >= item.sequence) return events;
  return [...events.slice(-255), item.event];
}

export function environmentInbox(
  environmentId: EnvironmentId,
  environmentLabel: string,
  snapshot: Pick<OrchestrationV2ShellSnapshot, "threads" | "snapshotSequence" | "projects">,
  events: InboxEvents,
  hidden: ReadonlySet<string>,
): InboxItem[] {
  const changes = new Map<OrchestrationLifecycleEvent["threadId"], OrchestrationLifecycleEvent[]>();
  for (const event of events) {
    if (event.environmentId !== environmentId || event.sequence <= snapshot.snapshotSequence)
      continue;
    const list = changes.get(event.threadId);
    if (list) list.push(event);
    else changes.set(event.threadId, [event]);
  }
  const projects = new Map(snapshot.projects.map((project) => [project.id, project.title]));
  const rows: InboxItem[] = [];
  for (const thread of snapshot.threads) {
    if (thread.deletedAt || thread.archivedAt) continue;
    const request = thread.pendingRuntimeRequest;
    let pending =
      request && request.kind !== "auth_refresh" && request.kind !== "dynamic_tool_call"
        ? {
            id: request.id,
            input: request.kind === "user_input",
            time: DateTime.toEpochMillis(request.createdAt),
          }
        : null;
    let failure =
      thread.status === "failed" && thread.settledOverride !== "settled"
        ? {
            runId: thread.latestRunId,
            time: DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt),
            error: thread.lastError ?? null,
          }
        : null;
    for (const event of changes.get(thread.id) ?? []) {
      switch (event.status) {
        case "waiting-input":
        case "waiting-approval":
          if (event.requestId && !pending)
            pending = {
              id: event.requestId,
              // The provider answers MCP elicitations with an approval decision.
              input: event.status === "waiting-input" && event.requestKind !== "mcp-elicitation",
              time: Date.parse(event.occurredAt),
            };
          break;
        case "input-resolved":
          if (pending?.id === event.requestId) pending = null;
          break;
        case "failed":
          if (thread.settledOverride !== "settled" || thread.latestRunId !== event.runId) {
            failure = { runId: event.runId, time: Date.parse(event.occurredAt), error: null };
          }
          break;
        case "running":
        case "completed":
        case "cancelled":
        case "interrupted":
          failure = null;
          break;
      }
    }
    if (!pending && !failure) continue;
    const ref = { environmentId, threadId: thread.id };
    if (hidden.has(threadKey(ref))) continue;
    const kind = pending ? (pending.input ? "input" : "approval") : "failed";
    const runId = failure?.runId ?? thread.latestRunId;
    const projectTitle = projects.get(thread.projectId) ?? null;
    rows.push({
      ...ref,
      key: JSON.stringify([environmentId, thread.id, kind, pending?.id ?? runId]),
      kind,
      environmentLabel,
      projectId: projectTitle === null ? null : thread.projectId,
      projectTitle,
      title: thread.title,
      requestId: pending?.id ?? null,
      runId,
      time: pending?.time ?? failure!.time,
      error: pending ? null : (failure?.error ?? null),
    });
  }
  return rows;
}
