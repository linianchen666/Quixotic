import { threadKey } from "@t3tools/client-runtime/state/entities";
import type {
  EnvironmentId,
  OrchestrationLifecycleEvent,
  OrchestrationLifecycleStreamItem,
  OrchestrationV2ShellSnapshot,
  RunId,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface InboxItem extends ScopedThreadRef {
  readonly key: string;
  readonly environmentLabel: string;
  readonly projectTitle: string | null;
  readonly title: string;
  readonly kind: "approval" | "input" | "failed";
  readonly requestId: RuntimeRequestId | null;
  readonly runId: RunId | null;
  readonly time: number;
  readonly error: string | null;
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
    rows.push({
      ...ref,
      key: JSON.stringify([environmentId, thread.id, kind, pending?.id ?? runId]),
      kind,
      environmentLabel,
      projectTitle: projects.get(thread.projectId) ?? null,
      title: thread.title,
      requestId: pending?.id ?? null,
      runId,
      time: pending?.time ?? failure!.time,
      error: pending ? null : (failure?.error ?? null),
    });
  }
  return rows;
}
