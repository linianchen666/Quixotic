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
import {
  buildInboxProjectOptions,
  collectInboxEvents,
  environmentInbox,
  filterInboxItems,
  INBOX_ALL_FILTER,
  INBOX_NO_PROJECT_FILTER,
  inboxProjectFilterValue,
  type InboxEvents,
  type InboxItem,
  type InboxMachine,
} from "./needsInput.logic";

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

it("filters by machine, project and status across duplicate project names, missing projects, switching and offline machines", () => {
  const sharedProjectId = ProjectId.make("p1");
  const secondLocalProjectId = ProjectId.make("p2");
  const uniqueProjectId = ProjectId.make("p3");
  const orphanProjectId = ProjectId.make("missing");
  const threadA = ThreadId.make("thread-a");
  const threadB = ThreadId.make("thread-b");
  const threadC = ThreadId.make("thread-c");
  const threadD = ThreadId.make("thread-d");
  const approvalRequest = { id: requestId, kind: "command", createdAt: now } as const;
  const inputRequest = {
    id: RuntimeRequestId.make("q1"),
    kind: "user_input",
    createdAt: now,
  } as const;

  const hostItems = environmentInbox(
    host,
    "office",
    {
      snapshotSequence: 10,
      projects: [
        { id: sharedProjectId, title: "Quixotic" } as never,
        { id: secondLocalProjectId, title: "Quixotic" } as never,
        { id: uniqueProjectId, title: "Docs" } as never,
      ],
      threads: [
        { ...base, id: threadA, projectId: sharedProjectId, title: "Host app A", status: "failed" },
        {
          ...base,
          id: threadB,
          projectId: secondLocalProjectId,
          title: "Host app B",
          pendingRuntimeRequest: approvalRequest,
        },
        {
          ...base,
          id: threadC,
          projectId: uniqueProjectId,
          title: "Host docs",
          pendingRuntimeRequest: inputRequest,
        },
        {
          ...base,
          id: threadD,
          projectId: orphanProjectId,
          title: "Host orphan",
          status: "failed",
        },
      ],
    },
    [],
    new Set(),
  );

  const remoteItems = environmentInbox(
    remote,
    "laptop",
    {
      snapshotSequence: 10,
      projects: [{ id: sharedProjectId, title: "Quixotic" } as never],
      threads: [
        {
          ...base,
          id: threadA,
          projectId: sharedProjectId,
          title: "Remote app A",
          status: "failed",
        },
      ],
    },
    [],
    new Set(),
  );

  const items: InboxItem[] = [...hostItems, ...remoteItems];
  const machines: InboxMachine[] = [
    { environmentId: host, label: "office", available: true },
    { environmentId: remote, label: "laptop", available: true },
  ];

  expect(hostItems.find((item) => item.title === "Host orphan")?.projectId).toBe(null);

  const allOptions = buildInboxProjectOptions(items, INBOX_ALL_FILTER);
  expect(allOptions.map((option) => (option.title === null ? "<none>" : option.label))).toEqual([
    "Docs",
    "Quixotic · laptop",
    "Quixotic · office · p1",
    "Quixotic · office · p2",
    "<none>",
  ]);

  const remoteQuixotic = inboxProjectFilterValue(remote, sharedProjectId);
  const remoteFiltered = filterInboxItems(items, machines, {
    environment: INBOX_ALL_FILTER,
    project: remoteQuixotic,
    status: INBOX_ALL_FILTER,
  });
  expect(remoteFiltered.visibleItems.map((item) => item.title)).toEqual(["Remote app A"]);
  expect(remoteFiltered.counts).toEqual({ all: 1, approval: 0, input: 0, failed: 1 });

  const hostSecondQuixotic = inboxProjectFilterValue(host, secondLocalProjectId);
  const hostP2Filtered = filterInboxItems(items, machines, {
    environment: host,
    project: hostSecondQuixotic,
    status: INBOX_ALL_FILTER,
  });
  expect(hostP2Filtered.projectOptions.map((option) => option.label)).toEqual([
    "Docs",
    "Quixotic · p1",
    "Quixotic · p2",
    "",
  ]);
  expect(hostP2Filtered.visibleItems.map((item) => item.title)).toEqual(["Host app B"]);
  expect(hostP2Filtered.counts).toEqual({ all: 1, approval: 1, input: 0, failed: 0 });

  const orphanFiltered = filterInboxItems(items, machines, {
    environment: host,
    project: INBOX_NO_PROJECT_FILTER,
    status: "failed",
  });
  expect(orphanFiltered.visibleItems.map((item) => item.title)).toEqual(["Host orphan"]);
  expect(orphanFiltered.counts).toEqual({ all: 1, approval: 0, input: 0, failed: 1 });

  const switched = filterInboxItems(items, machines, {
    environment: remote,
    project: hostSecondQuixotic,
    status: INBOX_ALL_FILTER,
  });
  expect(switched.effectiveProject).toBe(INBOX_ALL_FILTER);
  expect(switched.projectOptions.map((option) => option.label)).toEqual(["Quixotic"]);
  expect(switched.visibleItems.map((item) => item.title)).toEqual(["Remote app A"]);

  const machinesWithOffline: InboxMachine[] = [
    { environmentId: host, label: "office", available: true },
    { environmentId: remote, label: "laptop", available: false },
  ];
  const offlineSelected = filterInboxItems(hostItems, machinesWithOffline, {
    environment: remote,
    project: remoteQuixotic,
    status: INBOX_ALL_FILTER,
  });
  expect(offlineSelected.effectiveEnvironment).toBe(remote);
  expect(offlineSelected.effectiveProject).toBe(INBOX_ALL_FILTER);
  expect(offlineSelected.visibleItems).toEqual([]);
  expect(offlineSelected.unavailable).toEqual(["laptop"]);

  const connectedSelected = filterInboxItems(hostItems, machinesWithOffline, {
    environment: host,
    project: INBOX_ALL_FILTER,
    status: INBOX_ALL_FILTER,
  });
  expect(connectedSelected.unavailable).toEqual([]);
  expect(connectedSelected.counts).toEqual({ all: 4, approval: 1, input: 1, failed: 2 });

  const removedMachine = filterInboxItems(hostItems, [machines[0]!], {
    environment: remote,
    project: remoteQuixotic,
    status: INBOX_ALL_FILTER,
  });
  expect(removedMachine.effectiveEnvironment).toBe(INBOX_ALL_FILTER);
  expect(removedMachine.effectiveProject).toBe(INBOX_ALL_FILTER);
});
