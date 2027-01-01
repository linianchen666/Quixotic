import {
  CommandId,
  MessageId,
  RunId,
  ThreadId,
  type OrchestrationV2ContinueFailedThreadResult,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import { forkParked } from "../serverActivation.ts";
import { isActiveRun } from "./CommandPolicy.ts";
import * as SessionLifecycleEvents from "./SessionLifecycleEvents.ts";
import { WatchdogSource, watchdogSourceRun, watchdogWindow } from "./SessionWatchdogGuard.ts";
import { watchdogBackoffMs } from "./SessionWatchdogPolicy.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { makeWatchdogCheckpoint } from "./WatchdogCheckpoint.ts";

export class WatchdogError extends Schema.TaggedError<WatchdogError>()("WatchdogError", {
  reason: Schema.Literals(["invalid-thread", "storage", "dispatch-failed"]),
}) {}

interface State {
  readonly enabled: boolean;
  readonly attempt: number;
  readonly nextAttemptAt: number | null;
}

export class SessionWatchdog extends Context.Service<
  SessionWatchdog,
  {
    readonly get: (id: ThreadId) => Effect.Effect<State, WatchdogError>;
    readonly set: (id: ThreadId, enabled: boolean) => Effect.Effect<State, WatchdogError>;
    readonly subscribe: (id: ThreadId) => Stream.Stream<State, WatchdogError>;
    readonly continueNow: (
      id: ThreadId,
      expectedRunId: RunId,
    ) => Effect.Effect<OrchestrationV2ContinueFailedThreadResult, WatchdogError>;
  }
>()("quixotic-cli/orchestration-v2/SessionWatchdog") {}

interface Row {
  readonly run_id: string | null;
  readonly delivered_run_id: string | null;
  readonly attempt: number;
  readonly due_at: number | null;
}

const WATCHDOG_CONTINUE_PROMPT =
  "Continue from where the last run stopped. Check existing changes first, preserve uncommitted work, and avoid repeating completed steps.";
const messageId = (run: string) => MessageId.make(`watchdog:${run}`);
const storageError = () => new WatchdogError({ reason: "storage" });

export const make = Effect.fnUntraced(function* <E>(
  checkpoint: (thread: OrchestrationV2ThreadShell) => Effect.Effect<void, E>,
) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const feed = yield* SessionLifecycleEvents.SessionLifecycleEvents;
  const scheduler = yield* Scheduler.Scheduler;
  const locks = yield* KeyedLock.make<ThreadId>();
  const due = DueHint.make();
  const active = yield* SubscriptionRef.make(false);
  const changes = yield* PubSub.unbounded<ThreadId>();
  const notify = (id: ThreadId) => PubSub.publish(changes, id).pipe(Effect.asVoid);
  const deliveredRuns = new Map<ThreadId, RunId>();
  const isDelivered = (row: Row | undefined, id: ThreadId, runId: RunId) =>
    row?.delivered_run_id === runId || deliveredRuns.get(id) === runId;
  const markDelivered = (id: ThreadId, runId: RunId) => {
    deliveredRuns.delete(id);
    deliveredRuns.set(id, runId);
    if (deliveredRuns.size > 1024) {
      const oldest = deliveredRuns.keys().next().value;
      if (oldest !== undefined) deliveredRuns.delete(oldest);
    }
  };
  // Avoid projecting every session's events on installations with no opt-ins.
  const refreshSubscription = SubscriptionRef.updateEffect(active, () =>
    sql`SELECT 1 FROM session_watchdog LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(storageError),
    ),
  );

  const read = (id: ThreadId) =>
    sql<Row>`SELECT run_id, delivered_run_id, attempt, due_at FROM session_watchdog WHERE thread_id = ${id}`.pipe(
      Effect.map(([row]) => row),
      Effect.mapError(storageError),
    );
  const get = Effect.fn("SessionWatchdog.get")(function* (id: ThreadId) {
    const row = yield* read(id);
    return { enabled: !!row, attempt: row?.attempt ?? 0, nextAttemptAt: row?.due_at ?? null };
  });
  const set = Effect.fn("SessionWatchdog.set")(
    function* (id: ThreadId, enabled: boolean) {
      if (enabled) {
        const thread = yield* threads.getThreadShell(id).pipe(Effect.mapError(storageError));
        if (
          !thread ||
          thread.archivedAt ||
          thread.workflowRun ||
          thread.lineage.relationshipToParent === "subagent"
        ) {
          return yield* new WatchdogError({ reason: "invalid-thread" });
        }
        yield* sql`INSERT OR IGNORE INTO session_watchdog(thread_id) VALUES (${id})`.pipe(
          Effect.mapError(storageError),
        );
      } else {
        yield* sql`DELETE FROM session_watchdog WHERE thread_id = ${id}`.pipe(
          Effect.mapError(storageError),
        );
      }
      yield* refreshSubscription;
      yield* due.invalidate;
      yield* notify(id);
      return yield* get(id);
    },
    (effect, id) => locks.withLock(id, effect),
  );

  const subscribe = (id: ThreadId): Stream.Stream<State, WatchdogError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const initial = yield* get(id);
        const updates = Stream.fromSubscription(subscription).pipe(
          Stream.filter((changedId) => changedId === id),
          Stream.mapEffect(() => get(id)),
        );
        return Stream.concat(Stream.make(initial), updates).pipe(
          Stream.changesWith(
            (a, b) =>
              a.enabled === b.enabled &&
              a.attempt === b.attempt &&
              a.nextAttemptAt === b.nextAttemptAt,
          ),
        );
      }),
    );

  const evaluateManualContinue = Effect.fnUntraced(function* (id: ThreadId, expectedRunId: RunId) {
    const thread = yield* threads.getThreadShell(id).pipe(Effect.mapError(storageError));
    if (
      !thread ||
      thread.archivedAt ||
      thread.workflowRun ||
      thread.lineage.relationshipToParent === "subagent"
    ) {
      return yield* new WatchdogError({ reason: "invalid-thread" });
    }
    const row = yield* read(id);
    if (isDelivered(row, id, expectedRunId)) {
      return {
        _tag: "done" as const,
        result: { outcome: "already_continued" as const, nextAttemptAt: null },
      };
    }
    if (thread.latestRunId !== expectedRunId) {
      return {
        _tag: "done" as const,
        result: { outcome: "not_eligible" as const, nextAttemptAt: row?.due_at ?? null },
      };
    }
    if (thread.activeRunId || thread.pendingRuntimeRequest) {
      return {
        _tag: "done" as const,
        result: { outcome: "busy" as const, nextAttemptAt: row?.due_at ?? null },
      };
    }
    if (thread.status !== "failed") {
      return {
        _tag: "done" as const,
        result: { outcome: "not_eligible" as const, nextAttemptAt: row?.due_at ?? null },
      };
    }
    const earliest = watchdogWindow(thread, "manual");
    if (earliest === null) {
      return {
        _tag: "done" as const,
        result: { outcome: "not_eligible" as const, nextAttemptAt: row?.due_at ?? null },
      };
    }
    const now = yield* Clock.currentTimeMillis;
    if (earliest > now) {
      return {
        _tag: "done" as const,
        result: {
          outcome:
            thread.lastErrorClass === "usage_limit"
              ? ("waiting_for_limit_reset" as const)
              : ("not_eligible" as const),
          nextAttemptAt: earliest,
        },
      };
    }
    const records = yield* threads
      .getThreadRecords(id, ["runs", "turnItems"], {
        turnItemRunIds: [expectedRunId],
        turnItemTypes: ["error"],
        includeLatestExecutedRun: true,
        runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
      })
      .pipe(Effect.mapError(storageError));
    const run = watchdogSourceRun(thread, records);
    if (!run) {
      const busy = records.runs.some((entry) => isActiveRun(entry) || entry.status === "queued");
      return {
        _tag: "done" as const,
        result: {
          outcome: busy ? ("busy" as const) : ("not_eligible" as const),
          nextAttemptAt: row?.due_at ?? null,
        },
      };
    }
    return { _tag: "pending" as const, thread, row, runId: expectedRunId };
  });

  const continueNow = Effect.fn("SessionWatchdog.continueNow")(function* (
    id: ThreadId,
    expectedRunId: RunId,
  ) {
    const preparation = yield* locks.withLock(id, evaluateManualContinue(id, expectedRunId));

    if (preparation._tag === "done") return preparation.result;
    const { thread, runId } = preparation;
    yield* checkpoint(thread).pipe(
      Effect.mapError(() => new WatchdogError({ reason: "dispatch-failed" })),
    );
    return yield* locks.withLock(
      id,
      Effect.gen(function* () {
        const recheck = yield* evaluateManualContinue(id, expectedRunId);
        if (recheck._tag === "done") return recheck.result;
        if (recheck.thread.worktreePath !== thread.worktreePath) {
          return {
            outcome: "not_eligible" as const,
            nextAttemptAt: recheck.row?.due_at ?? null,
          };
        }
        const commandId = CommandId.make(`watchdog:${runId}`);
        const outcome = yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId,
            messageId: messageId(runId),
            threadId: id,
            text: WATCHDOG_CONTINUE_PROMPT,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(
            Effect.provideService(WatchdogSource, {
              commandId,
              runId,
              worktreePath: recheck.thread.worktreePath,
              mode: "manual",
            }),
            Effect.map((result) =>
              result.replayed ? ("already_continued" as const) : ("continued" as const),
            ),
            Effect.catch(() =>
              Effect.gen(function* () {
                const after = yield* read(id);
                if (isDelivered(after, id, runId)) return "already_continued" as const;
                return yield* new WatchdogError({ reason: "dispatch-failed" });
              }),
            ),
          );
        markDelivered(id, runId);
        if (recheck.row) {
          yield* sql`UPDATE session_watchdog SET run_id = ${runId}, due_at = NULL, delivered_run_id = ${runId}, dirty = 0 WHERE thread_id = ${id}`.pipe(
            Effect.mapError(storageError),
          );
          yield* due.invalidate;
          yield* notify(id);
        }
        return { outcome, nextAttemptAt: null };
      }),
    );
  });

  // Ready also covers the startup gap and reconnects. The current projection, rather
  // than a replayed historical failure, decides which run can still be continued.
  yield* forkParked(
    SubscriptionRef.changes(active).pipe(
      Stream.changes,
      Stream.switchMap((enabled) =>
        enabled
          ? feed.subscribe({
              statuses: ["failed", "completed", "cancelled", "interrupted", "input-resolved"],
            })
          : Stream.empty,
      ),
      Stream.runForEach((item) =>
        (item.kind === "ready"
          ? sql`UPDATE session_watchdog SET dirty = 1`
          : sql`UPDATE session_watchdog SET dirty = 1 WHERE thread_id = ${item.event.threadId}`
        ).pipe(Effect.andThen(due.invalidate)),
      ),
      (listen) => Effect.andThen(refreshSubscription, listen),
      Effect.tapError(() => Effect.logWarning("Reconnecting session watchdog")),
      Effect.retry(Schedule.spaced("5 seconds")),
    ),
  );

  const plan = Effect.fnUntraced(function* (id: ThreadId, now: number) {
    const row = yield* read(id);
    if (!row) return;
    yield* sql`UPDATE session_watchdog SET dirty = 0 WHERE thread_id = ${id}`;
    const thread = yield* threads.getThreadShell(id);
    if (!thread) {
      yield* sql`DELETE FROM session_watchdog WHERE thread_id = ${id}`;
      yield* refreshSubscription;
      yield* notify(id);
      return;
    }
    const runId = thread.latestRunId;
    const earliest = watchdogWindow(thread);
    if (earliest === null || !runId || isDelivered(row, id, runId)) {
      // Keep the chain while a continuation runs. A later manual run has a different message.
      yield* sql`UPDATE session_watchdog SET due_at = NULL WHERE thread_id = ${id}`;
      if (row.due_at !== null) yield* notify(id);
      return;
    }
    const records = yield* threads.getThreadRecords(id, ["runs", "turnItems"], {
      turnItemRunIds: [runId],
      turnItemTypes: ["error"],
      includeLatestExecutedRun: true,
      runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
    });
    const run = watchdogSourceRun(thread, records);
    if (!run) {
      yield* sql`UPDATE session_watchdog SET due_at = NULL WHERE thread_id = ${id}`;
      if (row.due_at !== null) yield* notify(id);
      return;
    }
    if (row.run_id !== runId || row.due_at === null) {
      const attempt =
        row.run_id && run.userMessageId === messageId(row.run_id) ? row.attempt + 1 : 0;
      const deadline = Math.max(now + watchdogBackoffMs(attempt), earliest);
      yield* sql`UPDATE session_watchdog SET run_id = ${runId}, attempt = ${attempt}, due_at = ${deadline} WHERE thread_id = ${id}`;
      yield* notify(id);
      return;
    }
    if (earliest > row.due_at) {
      yield* sql`UPDATE session_watchdog SET due_at = ${earliest} WHERE thread_id = ${id}`;
      yield* notify(id);
      return;
    }
    if (row.due_at <= now) return { thread, runId, deadline: row.due_at };
  });

  const check = Effect.fn("SessionWatchdog.check")(function* (id: ThreadId, now: number) {
    const pending = yield* locks.withLock(id, plan(id, now));
    if (!pending) return;
    const { thread, runId, deadline } = pending;
    // Do not block disable while Git is busy. A disabled or re-enabled row no longer
    // has the same deadline. The orchestrator also checks the run under its own lock.
    yield* checkpoint(thread);
    yield* locks.withLock(
      id,
      Effect.gen(function* () {
        const current = yield* read(id);
        if (
          current?.run_id !== runId ||
          current.due_at !== deadline ||
          isDelivered(current, id, runId)
        )
          return;
        const commandId = CommandId.make(`watchdog:${runId}`);
        yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId,
            messageId: messageId(runId),
            threadId: id,
            text: WATCHDOG_CONTINUE_PROMPT,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.provideService(WatchdogSource, {
              commandId,
              runId,
              worktreePath: thread.worktreePath,
              mode: "auto",
            }),
          );
        markDelivered(id, runId);
        yield* sql`UPDATE session_watchdog SET due_at = NULL, delivered_run_id = ${runId} WHERE thread_id = ${id}`;
        yield* notify(id);
      }),
    );
  });

  // Provider error details can arrive after the terminal event without a second status change.
  let rescanAt = 0;
  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now < rescanAt && (yield* due.isIdle(now))) return;
    const version = yield* due.version;
    const rows = yield* sql<{
      thread_id: string;
    }>`SELECT thread_id FROM session_watchdog WHERE dirty = 1 OR due_at <= ${now} OR ${now >= rescanAt ? 1 : 0}`;
    if (now >= rescanAt) rescanAt = now + 10 * 60_000;
    yield* Effect.forEach(
      rows,
      ({ thread_id }) =>
        check(ThreadId.make(thread_id), now).pipe(
          Effect.catch(() =>
            Effect.gen(function* () {
              yield* Effect.logWarning("Session watchdog deferred recovery", {
                threadId: thread_id,
              });
              const row = yield* read(ThreadId.make(thread_id));
              if (!row) return;
              const next = (yield* Clock.currentTimeMillis) + watchdogBackoffMs(row.attempt + 1);
              yield* sql`UPDATE session_watchdog SET attempt = attempt + 1, due_at = ${next} WHERE thread_id = ${thread_id}`;
              yield* notify(ThreadId.make(thread_id));
            }),
          ),
        ),
      { concurrency: 3, discard: true },
    );
    const [hint] = yield* sql<{
      wake: number | null;
    }>`SELECT MIN(CASE WHEN dirty = 1 THEN 0 ELSE due_at END) AS wake FROM session_watchdog`;
    yield* due.record(version, hint?.wake ?? Infinity, now);
  });
  yield* scheduler.register("session-watchdog", sweep);
  return SessionWatchdog.of({ get, set, subscribe, continueNow });
});

export const layer = Layer.effect(SessionWatchdog, Effect.flatMap(makeWatchdogCheckpoint, make));
