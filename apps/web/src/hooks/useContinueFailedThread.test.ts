import {
  EnvironmentId,
  OrchestrationV2SessionWatchdogError,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  runContinue: vi.fn(),
  toastAdd: vi.fn(),
  configLoaded: true,
  supportsWatchdog: true,
}));

vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.runContinue,
}));

vi.mock("../state/entities", () => ({
  readEnvironmentServerConfigLoaded: () => mocks.configLoaded,
  readEnvironmentSupportsSessionWatchdog: () => mocks.supportsWatchdog,
}));

vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: mocks.toastAdd },
}));

import { useContinueFailedThread } from "./useContinueFailedThread";

const threadRef = {
  environmentId: EnvironmentId.make("remote-env"),
  threadId: ThreadId.make("thread-failed"),
};
const otherEnvThreadRef = {
  environmentId: EnvironmentId.make("local-env"),
  threadId: ThreadId.make("thread-failed"),
};
const expectedRunId = RunId.make("run-failed-1");

describe("useContinueFailedThread", () => {
  beforeEach(() => {
    mocks.runContinue.mockReset();
    mocks.toastAdd.mockReset();
    mocks.configLoaded = true;
    mocks.supportsWatchdog = true;
  });

  it("targets the scoped environment with expectedRunId and returns true when recovery starts", async () => {
    mocks.runContinue.mockResolvedValueOnce(
      Exit.succeed({ outcome: "continued", nextAttemptAt: null }),
    );
    const continueFailedThread = useContinueFailedThread();
    await expect(continueFailedThread(threadRef, expectedRunId)).resolves.toBe(true);
    expect(mocks.runContinue).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, expectedRunId },
    });
    expect(mocks.toastAdd).not.toHaveBeenCalled();
  });

  it("does not call the RPC when expectedRunId is missing", async () => {
    const continueFailedThread = useContinueFailedThread();
    await expect(continueFailedThread(threadRef, null)).resolves.toBe(false);
    await expect(continueFailedThread(threadRef, undefined)).resolves.toBe(false);
    expect(mocks.runContinue).not.toHaveBeenCalled();
    expect(mocks.toastAdd).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent requests per environment, thread, and expectedRunId without blocking other environments", async () => {
    let resolveRemote!: (value: unknown) => void;
    mocks.runContinue
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRemote = resolve;
          }),
      )
      .mockResolvedValueOnce(Exit.succeed({ outcome: "continued", nextAttemptAt: null }));

    const continueFailedThread = useContinueFailedThread();
    const first = continueFailedThread(threadRef, expectedRunId);
    const duplicate = continueFailedThread(threadRef, expectedRunId);
    await expect(duplicate).resolves.toBe(false);
    expect(mocks.runContinue).toHaveBeenCalledTimes(1);

    await expect(continueFailedThread(otherEnvThreadRef, expectedRunId)).resolves.toBe(true);
    expect(mocks.runContinue).toHaveBeenCalledTimes(2);
    expect(mocks.runContinue).toHaveBeenLastCalledWith({
      environmentId: otherEnvThreadRef.environmentId,
      input: { threadId: otherEnvThreadRef.threadId, expectedRunId },
    });

    resolveRemote(Exit.succeed({ outcome: "continued", nextAttemptAt: null }));
    await expect(first).resolves.toBe(true);
  });

  it("returns true with an info toast when recovery already started", async () => {
    mocks.runContinue.mockResolvedValueOnce(
      Exit.succeed({ outcome: "already_continued", nextAttemptAt: null }),
    );
    const continueFailedThread = useContinueFailedThread();
    await expect(continueFailedThread(threadRef, expectedRunId)).resolves.toBe(true);
    expect(mocks.toastAdd).toHaveBeenCalledWith(expect.objectContaining({ type: "info" }));
  });

  it.each(["waiting_for_limit_reset", "busy", "not_eligible"] as const)(
    "shows a warning toast and returns false for %s",
    async (outcome) => {
      mocks.runContinue.mockResolvedValueOnce(Exit.succeed({ outcome, nextAttemptAt: null }));
      const continueFailedThread = useContinueFailedThread();
      await expect(continueFailedThread(threadRef, expectedRunId)).resolves.toBe(false);
      expect(mocks.toastAdd).toHaveBeenCalledWith(expect.objectContaining({ type: "warning" }));
    },
  );

  it("shows an error toast, returns false on RPC failure, and allows retrying afterwards", async () => {
    mocks.runContinue
      .mockResolvedValueOnce(
        Exit.fail(
          new OrchestrationV2SessionWatchdogError({
            threadId: threadRef.threadId,
            reason: "dispatch-failed",
            cause: new Error("Connection lost"),
          }),
        ),
      )
      .mockResolvedValueOnce(Exit.succeed({ outcome: "continued", nextAttemptAt: null }));
    const continueFailedThread = useContinueFailedThread();
    await expect(continueFailedThread(threadRef, expectedRunId)).resolves.toBe(false);
    expect(mocks.toastAdd).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));

    await expect(continueFailedThread(threadRef, expectedRunId)).resolves.toBe(true);
    expect(mocks.runContinue).toHaveBeenCalledTimes(2);
  });

  it("releases the in-flight lock and propagates errors when the RPC promise rejects, allowing retry", async () => {
    const boom = new Error("Transport rejected");
    mocks.runContinue
      .mockRejectedValueOnce(boom)
      .mockResolvedValueOnce(Exit.succeed({ outcome: "continued", nextAttemptAt: null }));
    const continueFailedThread = useContinueFailedThread();

    await expect(continueFailedThread(threadRef, expectedRunId)).rejects.toThrow(boom);
    await expect(continueFailedThread(threadRef, expectedRunId)).resolves.toBe(true);
    expect(mocks.runContinue).toHaveBeenCalledTimes(2);
  });

  it("blocks legacy servers without calling the RPC", async () => {
    mocks.supportsWatchdog = false;
    const continueFailedThread = useContinueFailedThread();
    await expect(continueFailedThread(threadRef, expectedRunId)).resolves.toBe(false);
    expect(mocks.runContinue).not.toHaveBeenCalled();
    expect(mocks.toastAdd).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  });
});
