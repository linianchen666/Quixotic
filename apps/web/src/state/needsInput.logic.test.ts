import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  EnvironmentId,
  EventId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationLifecycleEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { collectInboxEvents, environmentInbox, type InboxEvents } from "./needsInput.logic";

const host = EnvironmentId.make("host");
const remote = EnvironmentId.make("remote");
const id = ThreadId.make("same-thread");
const requestId = RuntimeRequestId.make("approval");
const now = DateTime.makeUnsafe(1000);
const base = {
  id,
  projectId: ProjectId.make("project"),
  title: "Test",
  latestRunId: RunId.make("run"),
  status: "running",
  updatedAt: now,
  deletedAt: null,
  archivedAt: null,
  settledOverride: null,
  pendingRuntimeRequest: null,
} as OrchestrationV2ThreadShell;

const row = (
  patch: Partial<OrchestrationV2ThreadShell> = {},
  events: InboxEvents = [],
  environmentId = host,
) =>
  environmentInbox(
    environmentId,
    "Build machine",
    { threads: [{ ...base, ...patch }], projects: [], snapshotSequence: 10 },
    events,
    new Set(),
  );

function event(
  status: OrchestrationLifecycleEvent["status"],
  sequence: number,
): OrchestrationLifecycleEvent {
  return {
    sequence,
    eventId: EventId.make("event-" + sequence),
    threadId: id,
    threadTitle: base.title,
    environmentId: host,
    projectId: base.projectId,
    runId: base.latestRunId,
    occurredAt: DateTime.formatIso(now),
    parentThreadId: null,
    isSubagentChild: false,
    status,
    requestId,
  };
}

it("keeps identical ids on different machines separate, including child requests and failures", () => {
  const failed = { status: "failed", lastError: "Disconnected" } as const;
  const local = row(failed);
  const other = row(failed, [], remote);
  expect(local[0]?.key).not.toBe(other[0]?.key);
  expect(local[0]?.error).toBe("Disconnected");
  const pending = { id: requestId, kind: "user_input", createdAt: now } as const;
  expect(row({ ...failed, pendingRuntimeRequest: pending })[0]?.kind).toBe("input");
  expect(row({ pendingRuntimeRequest: { ...pending, kind: "command" } })[0]?.kind).toBe("approval");
  expect(row({ ...failed, settledOverride: "settled" })).toEqual([]);
  expect(row({ ...failed, archivedAt: now })).toEqual([]);
  expect(row({ ...failed, deletedAt: now })).toEqual([]);
  expect(
    environmentInbox(
      host,
      "local",
      { threads: [{ ...base, ...failed }], projects: [], snapshotSequence: 10 },
      [],
      new Set([threadKey({ environmentId: host, threadId: id })]),
    ),
  ).toEqual([]);
});

it("handles live requests before shell updates and retires them only for the matching resolution", () => {
  const approval = event("waiting-approval", 11);
  const resolved = event("input-resolved", 12);
  expect(row({}, [approval])[0]?.kind).toBe("approval");
  expect(row({}, [approval], remote)).toEqual([]);
  expect(
    row({}, [approval, { ...resolved, requestId: RuntimeRequestId.make("other") }]),
  ).toHaveLength(1);
  expect(row({}, [approval, resolved])).toEqual([]);
  expect(row({}, [event("waiting-input", 13)])[0]?.kind).toBe("input");
  expect(
    row({}, [{ ...event("waiting-input", 13), requestKind: "mcp-elicitation" }])[0]?.kind,
  ).toBe("approval");
  expect(row({}, [event("failed", 14)])[0]?.kind).toBe("failed");
  expect(row({ status: "failed" }, [event("running", 15)])).toEqual([]);
  expect(row({ status: "failed" }, [event("completed", 16)])).toEqual([]);
});

it("drops repeated pushes and replaces stale events with current shell state on reconnect", () => {
  const push = { kind: "lifecycle", sequence: 12, event: event("waiting-input", 12) } as const;
  const events = collectInboxEvents([], push);
  expect(collectInboxEvents(events, push)).toBe(events);
  expect(collectInboxEvents(events, { ...push, sequence: 11 })).toBe(events);
  expect(row({}, [event("failed", 10)])).toEqual([]);
  const reconnected = collectInboxEvents(events, { kind: "ready", sequence: 20 });
  expect(row({}, reconnected)).toEqual([]);
  expect(row({ status: "failed" }, reconnected)[0]?.kind).toBe("failed");
});
