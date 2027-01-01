import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import type { SessionWatchdogHookResult } from "./SessionWatchdogControl";
import {
  isSessionWatchdogEligibleThread,
  resolveSessionWatchdogBannerProps,
  resolveSessionWatchdogStateInput,
} from "./sessionWatchdogWiring";

const ENV_ID = EnvironmentId.make("env-remote");
const THREAD_ID = ThreadId.make("thread-normal");
const PROJECT_ID = ProjectId.make("project-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const TIMESTAMP = DateTime.makeUnsafe("2026-04-01T10:00:00.000Z");

function makeRawThreadShell(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Normal session",
    providerInstanceId: PROVIDER_INSTANCE_ID,
    modelSelection: {
      instanceId: PROVIDER_INSTANCE_ID,
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: RunId.make("run-1"),
    activeRunId: null,
    status: "failed",
    lastErrorClass: "provider_error",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: TIMESTAMP,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [PROVIDER_INSTANCE_ID],
    itemCount: 2,
    visibleItemCount: 2,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeWatchdogHookResult(
  overrides: Partial<SessionWatchdogHookResult> = {},
): SessionWatchdogHookResult {
  return {
    supported: true,
    state: { enabled: false, attempt: 0, nextAttemptAt: null },
    saving: false,
    canConfigure: true,
    canContinue: true,
    toggle: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("sessionWatchdogWiring", () => {
  it("handles loading, draft, and missing-snapshot states safely without crashing", () => {
    const stateInput = resolveSessionWatchdogStateInput({
      routeEnvironmentId: ENV_ID,
      routeThreadId: THREAD_ID,
      activeThread: undefined,
      isServerThread: false,
      activeThreadShell: null,
      serverSupportsWatchdog: true,
      automaticEnvironment: false,
    });
    expect(stateInput).toEqual({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      supported: false,
      automaticEnvironment: false,
    });

    const bannerProps = resolveSessionWatchdogBannerProps({
      activeThreadShell: null,
      activeThreadRef: null,
      serverRuntime: null,
      pendingApprovalsCount: 0,
      pendingUserInputsCount: 0,
      sessionWatchdog: makeWatchdogHookResult({ supported: false }),
      onContinueNow: vi.fn(async () => true),
    });
    expect(bannerProps).toBeNull();
  });

  it("enables watchdog and reads runtime status fields from .source on real presentThreadShell output", () => {
    // presentThreadShell normalizes omitted workflowRun to null.
    const shell = presentThreadShell(
      ENV_ID,
      makeRawThreadShell({
        status: "failed",
        lastErrorClass: "provider_error",
        activeRunId: null,
        latestRunStopRequested: true,
        latestRunBackgroundWake: true,
      }),
    );
    expect(shell.workflowRun).toBeNull();

    const stateInput = resolveSessionWatchdogStateInput({
      routeEnvironmentId: ENV_ID,
      routeThreadId: THREAD_ID,
      activeThread: shell,
      isServerThread: true,
      activeThreadShell: shell,
      serverSupportsWatchdog: true,
      automaticEnvironment: false,
    });
    expect(stateInput.supported).toBe(true);
    expect(stateInput.environmentId).toBe(ENV_ID);
    expect(stateInput.threadId).toBe(THREAD_ID);

    const threadRef = { environmentId: ENV_ID, threadId: THREAD_ID };
    const bannerProps = resolveSessionWatchdogBannerProps({
      activeThreadShell: shell,
      activeThreadRef: threadRef,
      serverRuntime: null,
      pendingApprovalsCount: 0,
      pendingUserInputsCount: 0,
      sessionWatchdog: makeWatchdogHookResult({ supported: true }),
      onContinueNow: vi.fn(async () => true),
    });
    expect(bannerProps).not.toBeNull();
    expect(bannerProps?.threadRef).toEqual(threadRef);
    expect(bannerProps?.expectedRunId).toBe(RunId.make("run-1"));
    expect(bannerProps?.threadStatus).toBe("failed");
    expect(bannerProps?.lastErrorClass).toBe("provider_error");
    expect(bannerProps?.activeRunId).toBeNull();
    expect(bannerProps?.requestPending).toBe(false);
    expect(bannerProps?.settled).toBe(false);
    expect(bannerProps?.stopRequested).toBe(true);
    expect(bannerProps?.backgroundWake).toBe(true);
  });

  it("excludes workflow, subagent, archived, deleted, and legacy-server sessions", () => {
    const workflowShell = presentThreadShell(
      ENV_ID,
      makeRawThreadShell({
        workflowRun: {
          workflowId: "wf-1",
          workflowName: "CI",
          runId: "wf-run-1",
          stepId: "step-1",
          stepName: "Build",
        } as unknown as NonNullable<OrchestrationV2ThreadShell["workflowRun"]>,
      }),
    );
    expect(isSessionWatchdogEligibleThread(true, workflowShell)).toBe(false);

    const subagentShell = presentThreadShell(
      ENV_ID,
      makeRawThreadShell({
        lineage: {
          rootThreadId: ThreadId.make("thread-root"),
          parentThreadId: ThreadId.make("thread-root"),
          relationshipToParent: "subagent",
        },
      }),
    );
    expect(isSessionWatchdogEligibleThread(true, subagentShell)).toBe(false);

    const archivedShell = presentThreadShell(ENV_ID, makeRawThreadShell({ archivedAt: TIMESTAMP }));
    expect(isSessionWatchdogEligibleThread(true, archivedShell)).toBe(false);

    const deletedShell = presentThreadShell(ENV_ID, makeRawThreadShell({ deletedAt: TIMESTAMP }));
    expect(isSessionWatchdogEligibleThread(true, deletedShell)).toBe(false);

    const normalShell = presentThreadShell(ENV_ID, makeRawThreadShell());
    const legacyInput = resolveSessionWatchdogStateInput({
      routeEnvironmentId: ENV_ID,
      routeThreadId: THREAD_ID,
      activeThread: normalShell,
      isServerThread: true,
      activeThreadShell: normalShell,
      serverSupportsWatchdog: false,
      automaticEnvironment: false,
    });
    expect(legacyInput.supported).toBe(false);
  });

  it("marks requestPending when pendingRuntimeRequest is present on .source or local counts are non-zero", () => {
    const approvalShell = presentThreadShell(
      ENV_ID,
      makeRawThreadShell({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-1"),
          kind: "command",
          createdAt: TIMESTAMP,
        },
      }),
    );
    const threadRef = { environmentId: ENV_ID, threadId: THREAD_ID };
    const fromShell = resolveSessionWatchdogBannerProps({
      activeThreadShell: approvalShell,
      activeThreadRef: threadRef,
      serverRuntime: null,
      pendingApprovalsCount: 0,
      pendingUserInputsCount: 0,
      sessionWatchdog: makeWatchdogHookResult({ supported: true }),
      onContinueNow: vi.fn(async () => true),
    });
    expect(fromShell?.requestPending).toBe(true);

    const cleanShell = presentThreadShell(ENV_ID, makeRawThreadShell());
    const fromLocalApproval = resolveSessionWatchdogBannerProps({
      activeThreadShell: cleanShell,
      activeThreadRef: threadRef,
      serverRuntime: null,
      pendingApprovalsCount: 1,
      pendingUserInputsCount: 0,
      sessionWatchdog: makeWatchdogHookResult({ supported: true }),
      onContinueNow: vi.fn(async () => true),
    });
    expect(fromLocalApproval?.requestPending).toBe(true);

    // Guard null activeThreadRef even when shell and supported are set.
    const nullRef = resolveSessionWatchdogBannerProps({
      activeThreadShell: cleanShell,
      activeThreadRef: null,
      serverRuntime: null,
      pendingApprovalsCount: 0,
      pendingUserInputsCount: 0,
      sessionWatchdog: makeWatchdogHookResult({ supported: true }),
      onContinueNow: vi.fn(async () => true),
    });
    expect(nullRef).toBeNull();
  });

  it("falls back to serverRuntime for lastErrorClass and usageLimitResetAt when source omits them", () => {
    const shellWithoutErrorMeta = presentThreadShell(
      ENV_ID,
      makeRawThreadShell({
        status: "failed",
        lastErrorClass: undefined,
        usageLimitResetAt: undefined,
        activeRunId: RunId.make("run-active"),
        settledOverride: "settled",
      }),
    );
    const bannerProps = resolveSessionWatchdogBannerProps({
      activeThreadShell: shellWithoutErrorMeta,
      activeThreadRef: { environmentId: ENV_ID, threadId: THREAD_ID },
      serverRuntime: {
        lastErrorClass: "usage_limit",
        usageLimitResetAt: "2026-04-01T12:00:00.000Z",
      },
      pendingApprovalsCount: 0,
      pendingUserInputsCount: 0,
      sessionWatchdog: makeWatchdogHookResult({ supported: true }),
      onContinueNow: vi.fn(async () => true),
    });
    expect(bannerProps?.lastErrorClass).toBe("usage_limit");
    expect(bannerProps?.usageLimitResetAt).toBe("2026-04-01T12:00:00.000Z");
    expect(bannerProps?.activeRunId).toBe(RunId.make("run-active"));
    expect(bannerProps?.settled).toBe(true);
  });
});
