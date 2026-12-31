import {
  type OrchestrationLifecycleEvent,
  type OrchestrationLifecycleStatus,
  type OrchestrationLifecycleStreamItem,
  type OrchestrationV2DomainEvent,
  OrchestrationV2LifecycleEventsError,
  OrchestrationV2ProviderFailureClass,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2SubscribeLifecycleEventsInput,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export class SessionLifecycleEvents extends Context.Service<
  SessionLifecycleEvents,
  {
    readonly subscribe: (
      input: OrchestrationV2SubscribeLifecycleEventsInput,
    ) => Stream.Stream<OrchestrationLifecycleStreamItem, OrchestrationV2LifecycleEventsError>;
  }
>()("quixotic-cli/orchestration-v2/SessionLifecycleEvents") {}

const isLifecycleError = Schema.is(OrchestrationV2LifecycleEventsError);
const isFailureClass = Schema.is(OrchestrationV2ProviderFailureClass);
const eventTypes = ["run.created", "run.updated", "runtime-request.updated"] as const;
type Change = Extract<OrchestrationV2DomainEvent, { type: (typeof eventTypes)[number] }>;

function statusOf(event: Change): OrchestrationLifecycleStatus | null {
  if (event.type === "runtime-request.updated") {
    const { kind, status } = event.payload;
    if (kind === "auth_refresh" || kind === "dynamic_tool_call") return null;
    if (status !== "pending") return "input-resolved";
    return kind === "user_input" || kind === "mcp-elicitation"
      ? "waiting-input"
      : "waiting-approval";
  }
  switch (event.payload.status) {
    case "running":
    case "completed":
    case "failed":
    case "interrupted":
    case "cancelled":
      return event.payload.status;
    default:
      return null;
  }
}

const make = Effect.gen(function* () {
  const store = yield* OrchestrationEventStore.OrchestrationEventStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const sql = yield* SqlClient.SqlClient;

  // Checkpoint and provider metadata writes can repeat a status, even across a reconnect.
  const unchanged = (event: Change, sequence: number) =>
    sql<{ status: string }>`
      SELECT json_extract(payload_json, '$.status') AS status
      FROM orchestration_events
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id = ${event.threadId} AND sequence < ${sequence}
        AND ${
          event.type === "runtime-request.updated"
            ? sql`event_type = 'runtime-request.updated'`
            : sql`event_type IN ('run.created', 'run.updated')`
        }
        AND json_extract(payload_json, '$.id') = ${event.payload.id}
      ORDER BY sequence DESC LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map(([previous]) => previous?.status === event.payload.status),
    );

  const project = Effect.fnUntraced(function* (
    { event, sequence, commandId }: OrchestrationV2StoredEvent,
    input: OrchestrationV2SubscribeLifecycleEventsInput,
  ) {
    if (
      event.type !== "run.created" &&
      event.type !== "run.updated" &&
      event.type !== "runtime-request.updated"
    )
      return null;
    const status = statusOf(event);
    if (!status || (input.statuses?.length && !input.statuses.includes(status))) return null;
    if (event.type !== "run.created" && (yield* unchanged(event, sequence))) return null;
    const shell = yield* threads.getThreadShell(event.threadId);
    if (!shell || (input.projectId !== undefined && shell.projectId !== input.projectId))
      return null;
    const isSubagentChild = shell.lineage.relationshipToParent === "subagent";
    if (isSubagentChild && !input.includeSubagentChildren) return null;
    const runId =
      event.type === "runtime-request.updated" ? (event.runId ?? null) : event.payload.id;
    let errorClass =
      status === "failed" && runId === shell.latestRunId ? shell.lastErrorClass : undefined;
    // On replay a later run can already own the shell. Never attribute its failure to this run.
    if (status === "failed" && commandId !== null) {
      const [failure] = yield* sql<{ category: string | null }>`
        SELECT json_extract(payload_json, '$.failure.class') AS category
        FROM orchestration_events INDEXED BY idx_orch_events_command_id
        WHERE command_id = ${commandId} AND stream_id = ${event.threadId}
          AND event_type = 'turn-item.updated' AND json_extract(payload_json, '$.type') = 'error'
          AND json_extract(payload_json, '$.runId') = ${runId}
        ORDER BY sequence DESC LIMIT 1
      `.pipe(NodeSqliteClient.readOnly);
      if (isFailureClass(failure?.category)) errorClass = failure.category;
    }
    const change: OrchestrationLifecycleEvent = {
      sequence,
      eventId: event.id,
      environmentId,
      projectId: shell.projectId,
      threadId: event.threadId,
      threadTitle: shell.title,
      parentThreadId: shell.lineage.parentThreadId,
      isSubagentChild,
      runId,
      status,
      occurredAt: DateTime.formatIso(event.occurredAt),
      ...(status === "failed" ? { errorClass: errorClass ?? "unknown" } : {}),
      ...(event.type === "runtime-request.updated"
        ? { requestId: event.payload.id, requestKind: event.payload.kind }
        : {}),
    };
    return { kind: "lifecycle" as const, sequence, event: change };
  });

  const open = Effect.fn("SessionLifecycleEvents.subscribe")(function* (
    input: OrchestrationV2SubscribeLifecycleEventsInput,
  ) {
    const highWater = yield* store.latestApplicationSequence;
    const pruned = yield* store.prunedThroughSequence;
    const sequence = Math.max(highWater, pruned);
    const cursor = input.afterSequence ?? sequence;
    if (cursor < pruned) {
      return yield* new OrchestrationV2LifecycleEventsError({
        reason: "cursor_expired",
        message: "The lifecycle cursor is outside retained history.",
      });
    }
    if (cursor > sequence) {
      return yield* new OrchestrationV2LifecycleEventsError({
        reason: "cursor_ahead",
        message: "The lifecycle cursor is ahead of this environment.",
      });
    }
    const changes = store
      .streamProjectedApplicationEvents({
        afterSequence: cursor,
        agentEventTypes: eventTypes,
        requireRetainedHistory: true,
        filter: (row) =>
          "event" in row && (input.threadId === undefined || input.threadId === row.event.threadId),
        project: (row) => row,
      })
      .pipe(
        Stream.filter((row): row is OrchestrationV2StoredEvent => "event" in row),
        Stream.mapEffect((row) => project(row, input)),
        Stream.filter((item) => item !== null),
      );
    return Stream.concat(Stream.make({ kind: "ready" as const, sequence }), changes);
  });

  return SessionLifecycleEvents.of({
    subscribe: (input) =>
      Stream.unwrap(open(input)).pipe(
        Stream.mapError((cause) =>
          isLifecycleError(cause)
            ? cause
            : new OrchestrationV2LifecycleEventsError({
                reason: "stream_failed",
                message: "Failed to stream lifecycle events.",
                cause,
              }),
        ),
      ),
  });
});

export const layer = Layer.effect(SessionLifecycleEvents, make);
