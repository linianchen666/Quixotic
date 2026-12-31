import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  RunId,
  ThreadId,
  type OrchestrationLifecycleStreamItem,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import migrate from "../persistence/Migrations/121_SessionWatchdog.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SessionLifecycleEvents from "./SessionLifecycleEvents.ts";
import * as SessionWatchdog from "./SessionWatchdog.ts";
import { WatchdogSource, watchdogWindow } from "./SessionWatchdogGuard.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

const db = NodeSqliteClient.layer({ filename: ":memory:" });
const id = ThreadId.make("conversation");
const failed = (patch: Partial<OrchestrationV2ThreadShell> = {}) =>
  ({
    id,
    latestRunId: RunId.make("one"),
    status: "failed",
    latestRunCompletedAt: DateTime.makeUnsafe(0),
    lastErrorClass: "provider_error",
    lastError: "Agent terminated due to a network issue.",
    providerInstanceId: "test",
    lineage: { relationshipToParent: null },
    worktreePath: null,
    pendingRuntimeRequest: null,
    archivedAt: null,
    ...patch,
  }) as OrchestrationV2ThreadShell;

const setup = Effect.fn("test.setup")(function* () {
  yield* migrate;
  const events = yield* Queue.unbounded<OrchestrationLifecycleStreamItem>();
  let current = failed();
  let userMessageId = MessageId.make("user");
  const trace: string[] = [];
  let failCheckpoint = false;
  let hiddenRun: "queued" | "completed" | undefined;
  let onCapture: Effect.Effect<void, SessionWatchdog.WatchdogError> = Effect.void;
  const start = Layer.effect(
    SessionWatchdog.SessionWatchdog,
    SessionWatchdog.make(() =>
      Effect.suspend((): Effect.Effect<void, string | SessionWatchdog.WatchdogError> => {
        trace.push("capture");
        return failCheckpoint ? Effect.fail("git unavailable") : onCapture;
      }),
    ),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Scheduler.layer,
        Layer.mock(SessionLifecycleEvents.SessionLifecycleEvents)({
          subscribe: () =>
            Stream.concat(
              Stream.make({ kind: "ready" as const, sequence: 0 }),
              Stream.fromQueue(events),
            ),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(current),
          getThreadRecords: (_id, _fields, filter) =>
            Effect.succeed({
              turnItems: [],
              runs: [
                {
                  id: current.latestRunId,
                  providerInstanceId: current.providerInstanceId,
                  status: current.status,
                  userMessageId,
                  ordinal: 1,
                  completedAt: current.latestRunCompletedAt,
                },
                ...(hiddenRun &&
                (hiddenRun === "queued"
                  ? filter?.runStatuses?.includes("queued")
                  : filter?.includeLatestExecutedRun)
                  ? [
                      {
                        id: RunId.make("hidden"),
                        status: hiddenRun,
                        ordinal: 2,
                        completedAt: DateTime.makeUnsafe(1),
                      },
                    ]
                  : []),
              ],
            } as never),
          dispatch: (command: OrchestrationV2ServerCommand) =>
            Effect.gen(function* () {
              const source = yield* WatchdogSource;
              assert.equal(source?.runId, current.latestRunId);
              assert.equal(command.commandId, source?.commandId);
              if (command.type !== "message.dispatch") throw new Error("Unexpected command");
              assert.equal(command.threadId, id);
              assert.equal(command.dispatchMode.type, "start_immediately");
              assert.include(command.text, "preserve uncommitted work");
              trace.push(command.commandId);
              userMessageId = command.messageId;
              return { sequence: 1, storedEvents: [] };
            }),
        }),
      ),
    ),
    Layer.build,
    Effect.map(Context.get(SessionWatchdog.SessionWatchdog)),
  );
  return {
    start,
    trace,
    setShell: (next: OrchestrationV2ThreadShell) => {
      current = next;
    },
    setHiddenRun: (run: typeof hiddenRun) => {
      hiddenRun = run;
    },
    disableDuringCapture: (watchdog: (typeof SessionWatchdog.SessionWatchdog)["Service"]) => {
      onCapture = watchdog.set(id, false).pipe(Effect.asVoid);
    },
    checkpointFails: (value: boolean) => {
      failCheckpoint = value;
    },
    notify: Queue.offer(events, {
      kind: "lifecycle",
      sequence: 1,
      event: { threadId: id, status: "failed" },
    } as OrchestrationLifecycleStreamItem),
  };
});

it.effect(
  "opt-in survives a restart, deduplicates notifications and backs off successive failed continues",
  () =>
    Effect.gen(function* () {
      const t = yield* setup();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const watchdog = yield* t.start;
          assert.isFalse((yield* watchdog.get(id)).enabled);
          yield* TestClock.adjust(5000);
          assert.deepEqual(t.trace, []);
          yield* watchdog.set(id, true);
          yield* TestClock.adjust(5000);
          assert.equal((yield* watchdog.get(id)).nextAttemptAt, 15000);
        }),
      );
      const watchdog = yield* t.start;
      yield* t.notify;
      yield* TestClock.adjust(5000);
      assert.deepEqual(t.trace, ["capture", "watchdog:one"]);
      yield* t.notify;
      yield* TestClock.adjust(10000);
      assert.deepEqual(t.trace, ["capture", "watchdog:one"]);
      t.setShell(failed({ latestRunId: RunId.make("two") }));
      yield* t.notify;
      yield* TestClock.adjust(5000);
      assert.deepEqual(yield* watchdog.get(id), {
        enabled: true,
        attempt: 1,
        nextAttemptAt: 40000,
      });
      yield* TestClock.adjust(9999);
      assert.equal(t.trace.length, 2);
      yield* TestClock.adjust(1);
      assert.deepEqual(t.trace, ["capture", "watchdog:one", "capture", "watchdog:two"]);
    }).pipe(Effect.provide(db)),
);

it.effect("disabling during Git capture prevents dispatch without waiting for the capture", () =>
  Effect.gen(function* () {
    const t = yield* setup();
    const watchdog = yield* t.start;
    yield* TestClock.adjust(0);
    t.disableDuringCapture(watchdog);
    yield* watchdog.set(id, true);
    yield* TestClock.adjust(15000);
    assert.deepEqual(t.trace, ["capture"]);
    assert.isFalse((yield* watchdog.get(id)).enabled);
  }).pipe(Effect.provide(db)),
);

it.effect("picks up a late reset time without another terminal event", () =>
  Effect.gen(function* () {
    const t = yield* setup();
    const watchdog = yield* t.start;
    yield* TestClock.adjust(0);
    t.setShell(failed({ lastErrorClass: "usage_limit" }));
    yield* watchdog.set(id, true);
    yield* TestClock.adjust("1 minute");
    assert.isNull((yield* watchdog.get(id)).nextAttemptAt);
    t.setShell(
      failed({ lastErrorClass: "usage_limit", usageLimitResetAt: "1970-01-01T00:11:00.000Z" }),
    );
    yield* TestClock.adjust("9 minutes");
    assert.equal((yield* watchdog.get(id)).nextAttemptAt, 660000);
    assert.deepEqual(t.trace, []);
    yield* TestClock.adjust("1 minute");
    assert.deepEqual(t.trace, ["capture", "watchdog:one"]);
  }).pipe(Effect.provide(db)),
);

it.effect(
  "skips Git capture and retries when a held queue or silent run supersedes a failure",
  () =>
    Effect.gen(function* () {
      const t = yield* setup();
      const watchdog = yield* t.start;
      yield* TestClock.adjust(0);
      yield* watchdog.set(id, true);
      yield* TestClock.adjust(5000);
      t.setHiddenRun("queued");
      yield* TestClock.adjust(10000);
      assert.isNull((yield* watchdog.get(id)).nextAttemptAt);
      t.setHiddenRun("completed");
      yield* t.notify;
      yield* TestClock.adjust(15000);
      assert.isNull((yield* watchdog.get(id)).nextAttemptAt);
      assert.deepEqual(t.trace, []);
    }).pipe(Effect.provide(db)),
);

it("only takes over an automatic quota snooze with no other resume scheduled", () => {
  const resetAt = "1970-01-01T00:01:00.000Z";
  const shell = failed({ lastErrorClass: "usage_limit", usageLimitResetAt: resetAt });
  const arm = limitRecoveryCommand(shell, false, 0, true);
  if (arm?.type !== "thread.metadata.update" || !arm.limitRecovery)
    throw new Error("Expected an automatic snooze");
  const recovery = {
    ...arm.limitRecovery,
    autoResume: arm.limitRecovery.autoResume ?? false,
    requestId: arm.commandId,
  };
  const limited = { ...shell, limitRecovery: recovery };
  assert.equal(watchdogWindow(limited), 60000);
  assert.isNull(watchdogWindow({ ...limited, limitRecovery: { ...recovery, autoResume: true } }));
  assert.isNull(
    watchdogWindow({
      ...limited,
      limitRecovery: { ...recovery, requestId: CommandId.make("manual-stop") },
    }),
  );
});

it.effect("a failed checkpoint defers the send and disabling cancels pending work", () =>
  Effect.gen(function* () {
    const t = yield* setup();
    const watchdog = yield* t.start;
    yield* TestClock.adjust(0);
    yield* watchdog.set(id, true);
    t.checkpointFails(true);
    yield* TestClock.adjust(10000);
    assert.deepEqual(t.trace, ["capture"]);
    assert.equal((yield* watchdog.get(id)).nextAttemptAt, 20000);
    t.checkpointFails(false);
    yield* watchdog.set(id, false);
    yield* t.notify;
    yield* TestClock.adjust(30000);
    assert.deepEqual(t.trace, ["capture"]);
    assert.isFalse((yield* watchdog.get(id)).enabled);
  }).pipe(Effect.provide(db)),
);

it.effect(
  "waits for an authoritative quota reset and abandons retries after a manual takeover",
  () =>
    Effect.gen(function* () {
      const t = yield* setup();
      const watchdog = yield* t.start;
      yield* TestClock.adjust(0);
      t.setShell(failed({ lastErrorClass: "usage_limit" }));
      yield* watchdog.set(id, true);
      yield* TestClock.adjust(20000);
      assert.deepEqual(t.trace, []);
      t.setShell(
        failed({ lastErrorClass: "usage_limit", usageLimitResetAt: "1970-01-01T00:01:00.000Z" }),
      );
      yield* t.notify;
      yield* TestClock.adjust(39999);
      assert.deepEqual(t.trace, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(t.trace, ["capture", "watchdog:one"]);
      t.setShell(failed({ latestRunId: RunId.make("two") }));
      yield* t.notify;
      yield* TestClock.adjust(5000);
      t.setShell(failed({ latestRunId: RunId.make("manual"), status: "running" }));
      yield* TestClock.adjust(20000);
      assert.equal(t.trace.length, 2);
    }).pipe(Effect.provide(db)),
);

it("respects Stop, pending requests, archive, settled state and existing limit recovery", () => {
  for (const patch of [
    { latestRunStopRequested: true },
    { pendingRuntimeRequest: { kind: "user_input" } },
    { archivedAt: DateTime.makeUnsafe(1) },
    { settledOverride: "settled" },
    { activeRunId: RunId.make("new") },
    { lastErrorClass: "usage_limit", usageLimitResetAt: "1970-01-01T00:00:00.000Z" },
    {
      lastErrorClass: "usage_limit",
      usageLimitResetAt: "1970-01-01T00:01:00.000Z",
      limitRecovery: { runId: RunId.make("one") },
    },
  ])
    assert.isNull(watchdogWindow(failed(patch as Partial<OrchestrationV2ThreadShell>)));
});
