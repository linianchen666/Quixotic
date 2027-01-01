import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";

import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SessionLifecycleEvents from "./SessionLifecycleEvents.ts";
import * as SessionWatchdog from "./SessionWatchdog.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { WatchdogSource } from "./SessionWatchdogGuard.ts";

const instanceId = ProviderInstanceId.make("codex");
const runtime = ProviderReplayHarness.layerWithRegistry(
  { name: "session-watchdog-dispatch" },
  ProviderAdapterRegistry.layerSingle({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("No provider should run during dispatch tests"),
  }),
  { runEffectWorker: false },
);

const management = Layer.unwrap(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: orchestrator.getThreadShell,
      getThreadRecords: orchestrator.getThreadRecords,
      dispatch: orchestrator.dispatch,
    });
  }),
).pipe(Layer.provide(runtime));
const layer = Layer.mergeAll(
  runtime,
  Scheduler.layer,
  management,
  SessionLifecycleEvents.layer.pipe(
    Layer.provide(management),
    Layer.provide(OrchestrationEventStore.layer),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env")),
      }),
    ),
  ),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

it.effect(
  "a live failure starts one continuation and the command lock refuses stale deliveries",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("watchdog-dispatch");
      yield* orchestrator.dispatch({
        type: "thread.create",
        threadId,
        commandId: CommandId.make("create"),
        projectId: ProjectId.make("watchdog-project"),
        title: "Recovery",
        modelSelection: { instanceId, model: "test-model" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        threadId,
        commandId: CommandId.make("start"),
        messageId: MessageId.make("first"),
        text: "Work",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const source = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const checkpoints: string[] = [];
      const watchdog = yield* SessionWatchdog.make((thread) =>
        Effect.sync(() => {
          checkpoints.push(thread.id);
        }),
      );
      yield* watchdog.set(threadId, true);
      // Flush the ready frame and the initial scan before writing the failure.
      yield* TestClock.adjust("5 seconds");
      assert.isNull((yield* watchdog.get(threadId)).nextAttemptAt);
      yield* sink.write({
        events: [
          {
            id: EventId.make("failed"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...source, status: "failed", startedAt: now, completedAt: now },
          },
          {
            id: EventId.make("network"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("network"),
              type: "error",
              threadId,
              runId: source.id,
              nodeId: source.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Disconnected",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "transport_error",
                message: "Network issue",
                code: "ECONNRESET",
                retryable: true,
              },
            },
          },
        ],
      });
      const send = (key: string) => {
        const commandId = CommandId.make(key);
        return orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId,
            messageId: MessageId.make(key),
            threadId,
            text: "Continue",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.provideService(WatchdogSource, {
              commandId,
              runId: source.id,
              worktreePath: null,
            }),
          );
      };
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* watchdog.get(threadId)).nextAttemptAt, 15000);
      assert.isEmpty(checkpoints);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(checkpoints, [threadId]);
      const key = `watchdog:${source.id}`;
      const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.equal(runs[1]?.userMessageId, MessageId.make(key));
      assert.isTrue((yield* send(key)).replayed);
      assert.isTrue(yield* Effect.isFailure(send("stale")));
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "manual continueNow dispatches an ordinary provider failure under the command lock while auto refuses it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("watchdog-manual-dispatch");
      yield* orchestrator.dispatch({
        type: "thread.create",
        threadId,
        commandId: CommandId.make("manual-create"),
        projectId: ProjectId.make("watchdog-project"),
        title: "Manual Recovery",
        modelSelection: { instanceId, model: "test-model" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        threadId,
        commandId: CommandId.make("manual-start"),
        messageId: MessageId.make("manual-first"),
        text: "Work",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const source = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const checkpoints: string[] = [];
      const watchdog = yield* SessionWatchdog.make((thread) =>
        Effect.sync(() => {
          checkpoints.push(thread.id);
        }),
      );
      yield* sink.write({
        events: [
          {
            id: EventId.make("manual-failed"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...source, status: "failed", startedAt: now, completedAt: now },
          },
          {
            id: EventId.make("manual-error"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("manual-error"),
              type: "error",
              threadId,
              runId: source.id,
              nodeId: source.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Provider crashed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "provider_error",
                message: "Provider crashed unexpectedly",
                code: "INTERNAL",
                retryable: false,
              },
            },
          },
        ],
      });

      // Auto mode refuses a non-network provider failure inside the orchestrator lock.
      const autoCommandId = CommandId.make("forged-auto");
      const autoResult = yield* Effect.isFailure(
        orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: autoCommandId,
            messageId: MessageId.make("forged-auto"),
            threadId,
            text: "Continue",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.provideService(WatchdogSource, {
              commandId: autoCommandId,
              runId: source.id,
              worktreePath: null,
              mode: "auto",
            }),
          ),
      );
      assert.isTrue(autoResult);

      // Stale expectedRunId is rejected before checkpointing.
      assert.deepEqual(yield* watchdog.continueNow(threadId, RunId.make("stale-run")), {
        outcome: "not_eligible",
        nextAttemptAt: null,
      });
      assert.isEmpty(checkpoints);

      // Manual continue succeeds with auto-watchdog disabled and deduplicates repeat calls.
      assert.deepEqual(yield* watchdog.continueNow(threadId, source.id), {
        outcome: "continued",
        nextAttemptAt: null,
      });
      assert.deepEqual(checkpoints, [threadId]);
      assert.deepEqual(yield* watchdog.continueNow(threadId, source.id), {
        outcome: "already_continued",
        nextAttemptAt: null,
      });
      const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.lengthOf(runs, 2);
      assert.equal(runs[1]?.userMessageId, MessageId.make(`watchdog:${source.id}`));
    }).pipe(Effect.provide(layer)),
);
