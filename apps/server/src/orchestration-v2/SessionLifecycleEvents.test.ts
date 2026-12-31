import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as SessionLifecycleEvents from "./SessionLifecycleEvents.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread:listener");
const runId = RunId.make("run:listener");
const projectId = ProjectId.make("project:listener");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test" };
const at = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");
const run = (
  id: string,
  status: "running" | "failed" | "completed",
): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type: "run.updated",
  threadId,
  runId,
  occurredAt: at,
  payload: {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("message"),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: at,
    startedAt: at,
    completedAt: status === "running" ? null : at,
    checkpointId: null,
    contextHandoffId: null,
  },
});
const request = (
  id: string,
  kind: "user_input" | "permission",
  resolved = false,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type: "runtime-request.updated",
  threadId,
  runId,
  occurredAt: at,
  payload: {
    id: RuntimeRequestId.make(kind),
    nodeId: NodeId.make("node"),
    providerTurnId: null,
    nativeRequestRef: null,
    kind,
    status: resolved ? "resolved" : "pending",
    responseCapability: { type: "message" },
    createdAt: at,
    resolvedAt: resolved ? at : null,
  },
});

const storage = Layer.merge(OrchestrationEventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const services = SessionLifecycleEvents.layer.pipe(
  Layer.provide(
    Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env")),
    }),
  ),
  Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        return Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => projections.getThreadShell(id).pipe(Effect.orDie),
        });
      }),
    ),
  ),
  Layer.provideMerge(storage),
);

it.effect("replays missed transitions once, then follows commits across the ready boundary", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const service = yield* SessionLifecycleEvents.SessionLifecycleEvents;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* projections.apply({
      id: EventId.make("create"),
      type: "thread.created",
      threadId,
      occurredAt: at,
      payload: {
        id: threadId,
        projectId,
        title: "Listener",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId,
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
      },
    });
    const commit = Effect.fn("test.commit")(function* (...events: OrchestrationV2DomainEvent[]) {
      const rows = yield* store.appendAgentEvents({
        events,
        commandId: CommandId.make("command:" + events[0]!.id),
      });
      yield* store.publishCommitted(rows);
      return rows.at(-1)!.sequence;
    });
    const before = yield* commit(run("start", "running"));
    const end = yield* commit(
      run("metadata", "running"),
      request("input", "user_input"),
      request("answer", "user_input", true),
      request("approval", "permission"),
      run("fail", "failed"),
      run("checkpoint", "failed"),
    );
    const pull = yield* Stream.toPull(
      service.subscribe({ threadId, projectId, afterSequence: before }).pipe(Stream.rechunk(1)),
    );
    assert.deepEqual(yield* pull, [{ kind: "ready", sequence: end }]);
    yield* commit(run("resume", "running"));
    const take = Effect.fn("test.take")(function* () {
      const [item] = yield* pull;
      assert.equal(item.kind, "lifecycle");
      if (item.kind === "lifecycle")
        return [item.event.status, String(item.event.eventId), item.event.requestId];
      return [];
    });
    assert.deepEqual(yield* take(), ["waiting-input", "input", "user_input"]);
    assert.deepEqual(yield* take(), ["input-resolved", "answer", "user_input"]);
    assert.deepEqual(yield* take(), ["waiting-approval", "approval", "permission"]);
    assert.deepEqual(yield* take(), ["failed", "fail", undefined]);
    assert.deepEqual(yield* take(), ["running", "resume", undefined]);
    yield* commit(run("done", "completed"));
    assert.deepEqual(yield* take(), ["completed", "done", undefined]);
    const failures = yield* service
      .subscribe({ afterSequence: before, statuses: ["failed", "completed"] })
      .pipe(Stream.take(3), Stream.runCollect);
    assert.deepEqual(
      failures.map((item) => (item.kind === "ready" ? "ready" : item.event.eventId)),
      ["ready", "fail", "done"],
    );
  }).pipe(Effect.provide(services)),
);

it.effect("rejects stale and future cursors before acknowledging the stream", () =>
  Effect.gen(function* () {
    const service = yield* SessionLifecycleEvents.SessionLifecycleEvents;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
      VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, 10, ${DateTime.formatIso(at)})`;
    for (const [afterSequence, reason] of [
      [9, "cursor_expired"],
      [11, "cursor_ahead"],
    ] as const) {
      const error = yield* service.subscribe({ afterSequence }).pipe(Stream.runHead, Effect.flip);
      assert.equal(error.reason, reason);
    }
  }).pipe(Effect.provide(services)),
);

it.effect("stops instead of advancing past history pruned after the handshake", () =>
  Effect.gen(function* () {
    const service = yield* SessionLifecycleEvents.SessionLifecycleEvents;
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const [first] = yield* store.appendAgentEvents({ events: [run("missed", "failed")] });
    const error = yield* service.subscribe({ afterSequence: 0 }).pipe(
      Stream.tap((item) => {
        assert.equal(item.kind, "ready");
        return sql`INSERT INTO orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
          VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${first!.sequence}, ${DateTime.formatIso(at)})`.pipe(
          Effect.andThen(
            sql`DELETE FROM orchestration_events WHERE sequence <= ${first!.sequence}`,
          ),
          Effect.orDie,
        );
      }),
      Stream.runDrain,
      Effect.flip,
    );
    assert.equal(error.reason, "stream_failed");
    const retry = yield* service.subscribe({ afterSequence: 0 }).pipe(Stream.runHead, Effect.flip);
    assert.equal(retry.reason, "cursor_expired");
  }).pipe(Effect.provide(services)),
);
