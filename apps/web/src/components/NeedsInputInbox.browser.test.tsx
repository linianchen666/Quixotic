import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  RuntimeRequestId,
  DEFAULT_CLIENT_SETTINGS,
  type OrchestrationLifecycleEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../test/render";
import appCss from "../index.css?inline";
import { InboxButton, NeedsInputInbox } from "./NeedsInputInbox";

const calls = vi.hoisted(() => ({
  approval: vi.fn(),
  answer: vi.fn(),
  settle: vi.fn(),
  continueFailed: vi.fn(),
  subscribe: vi.fn(),
}));
vi.mock("../hooks/useContinueFailedThread", () => ({
  useContinueFailedThread: () => calls.continueFailed,
}));
vi.mock("../hooks/useSettings", () => ({
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select(DEFAULT_CLIENT_SETTINGS),
}));
vi.mock("../hooks/useThreadActions", () => ({
  useThreadActions: () => ({ settleThread: calls.settle }),
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => calls.approval }));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => calls.answer,
}));
vi.mock("./ui/sidebar", () => ({ useSidebar: () => ({ isMobile: true, setOpenMobile: vi.fn() }) }));
vi.mock("../state/orchestration", () => ({
  lifecycleEvents: (target: { environmentId: string }) => {
    calls.subscribe(target);
    return feeds(target.environmentId);
  },
}));
vi.mock("../state/presentation", () => ({
  environmentSummaries: {
    get environmentsAtom() {
      return machines;
    },
  },
}));
vi.mock("../state/shell", () => ({
  environmentShell: { stateValueAtom: (id: string) => shell(id) },
}));
vi.mock("../state/session", () => ({
  environmentSession: { sessionStateAtom: () => permission },
  sessionHasScope: (allowed: boolean) => allowed,
  useEnvironmentScope: () => true,
}));
vi.mock("../state/threads", () => ({
  environmentThreadShells: {
    get hiddenThreadKeysAtom() {
      return hidden;
    },
  },
  environmentThreadDetails: {
    statusAtom: () => live,
    errorAtom: () => noError,
    pendingRequestsAtom: () => pending,
  },
  threadEnvironment: { respondToApproval: {}, respondToUserInput: {} },
}));

const local = EnvironmentId.make("office");
const remote = EnvironmentId.make("laptop");
const threadId = ThreadId.make("same");
const localFailedRunId = RunId.make("run-office-failed");
const remoteFailedRunId = RunId.make("run-laptop-failed");
const requestId = RuntimeRequestId.make("review");
const when = DateTime.makeUnsafe("2026-01-01T13:00:00Z");
const machines = Atom.make(
  [local, remote].map((environmentId) => ({
    environmentId,
    environmentLabel: String(environmentId),
    isEnabled: true,
    connectionState: "connected",
  })),
);
const hidden = Atom.make(new Set<string>());
const live = Atom.make("live");
const permission = Atom.make(true);
const noError = Atom.make(null);
const feeds = Atom.family((_id: string) =>
  Atom.make(AsyncResult.success<ReadonlyArray<OrchestrationLifecycleEvent>>([])),
);
const shell = Atom.family((id: string) =>
  Atom.make({
    status: "live",
    snapshot: Option.some({
      snapshotSequence: 10,
      projects: [],
      threads: [
        {
          id: threadId,
          title: id === local ? "Build release" : "Check dependencies",
          updatedAt: when,
          pendingRuntimeRequest: null,
          status: id === local ? "failed" : "running",
          latestRunId: id === local ? localFailedRunId : null,
          lastError: "Connection reset by peer",
        } as OrchestrationV2ThreadShell,
      ],
    }),
  }),
);
const pending = Atom.make({
  approvals: [
    {
      requestId,
      requestKind: "command",
      detail: "pnpm install --offline",
      responseCapability: "live",
    },
  ],
  userInputs: [
    {
      requestId: RuntimeRequestId.make("question"),
      responseCapability: "live",
      questions: [
        { id: "branch", question: "Which branch?", options: [], allowCustomAnswer: true },
      ],
    },
  ],
});
const frame = (
  sequence: number,
  status: OrchestrationLifecycleEvent["status"],
  request: string = "review",
) =>
  ({
    environmentId: remote,
    threadId,
    sequence,
    status,
    requestId: RuntimeRequestId.make(request),
    occurredAt: DateTime.formatIso(when),
  }) as OrchestrationLifecycleEvent;

it("handles mobile approvals, scoped input and failure triage across two connected machines", async () => {
  vi.clearAllMocks();
  const { innerWidth: width, innerHeight: height } = window;
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(width, height) };
  await page.viewport(390, 844);
  using stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  stack.defer(registry.mount(permission));
  calls.approval.mockResolvedValue(AsyncResult.success(undefined));
  calls.answer.mockResolvedValue(AsyncResult.success(undefined));
  calls.settle.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(
    <RegistryContext value={registry}>
      <style>{appCss}</style>
      <InboxButton />
      <NeedsInputInbox />
    </RegistryContext>,
  );
  await screen.getByRole("button", { name: /Needs input/ }).click();
  expect(calls.subscribe).toHaveBeenCalledWith({
    environmentId: remote,
    input: { includeSubagentChildren: true },
  });
  const publish = (...events: OrchestrationLifecycleEvent[]) =>
    act(() => registry.set(feeds(remote), AsyncResult.success(events)));
  await publish(frame(11, "waiting-approval"));
  const review = page.getByRole("button", { name: /Check dependencies/ });
  await review.click();
  await expect.element(page.getByText("pnpm install --offline")).toBeVisible();
  const approve = page.getByRole("button", { name: "Approve", exact: true });
  expect(approve.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  expect(page.getByRole("dialog").element().scrollWidth).toBeLessThanOrEqual(390);
  await act(() => registry.set(live, "cached"));
  await expect.element(approve).not.toBeInTheDocument();
  await act(() => registry.set(live, "live"));
  await expect.element(approve).toBeEnabled();
  await act(() => registry.set(permission, false));
  await approve.click();
  expect(calls.approval).not.toHaveBeenCalled();
  await act(() => registry.set(permission, true));
  await approve.click();
  expect(calls.approval).toHaveBeenCalledWith({
    environmentId: remote,
    input: { threadId, requestId, decision: "accept" },
  });
  await expect.element(approve).toBeDisabled();
  await publish(frame(12, "input-resolved"));
  await expect.element(review).not.toBeInTheDocument();
  await publish(frame(13, "waiting-input", "question"));
  await review.click();
  await page.getByRole("textbox", { name: "Which branch?" }).fill("stable");
  await page.getByRole("button", { name: "Send answer" }).click();
  expect(calls.answer).toHaveBeenCalledWith({
    environmentId: remote,
    input: { threadId, requestId: "question", answers: { branch: "stable" } },
  });
  await publish(frame(14, "waiting-approval"));
  await review.click();
  await page.getByRole("button", { name: "Decline", exact: true }).click();
  expect(calls.approval).toHaveBeenCalledTimes(2);
  expect(calls.approval).toHaveBeenLastCalledWith({
    environmentId: remote,
    input: { threadId, requestId, decision: "decline" },
  });
  await act(() =>
    registry.set(shell(remote), { ...registry.get(shell(remote)), status: "cached" }),
  );
  await expect.element(review).not.toBeInTheDocument();
  await expect.element(page.getByText(/Waiting for a connection to laptop/)).toBeVisible();
  await page.viewport(1280, 800);
  await act(() =>
    registry.set(
      machines,
      registry.get(machines).map((entry) => ({
        ...entry,
        environmentLabel: "Shared",
      })),
    ),
  );
  await expect
    .element(
      page
        .getByRole("button", { name: /Build release/ })
        .getByText("Shared · office", { exact: true }),
    )
    .toBeVisible();
  await expect.element(page.getByText(/Waiting for a connection to Shared · laptop/)).toBeVisible();
  await act(() => {
    const { snapshot } = registry.get(shell(remote));
    registry.set(shell(remote), {
      status: "live",
      snapshot: Option.map(snapshot, (value) => ({
        ...value,
        snapshotSequence: 20,
        threads: value.threads.map((thread) => ({
          ...thread,
          pendingRuntimeRequest: { id: requestId, kind: "command" as const, createdAt: when },
        })),
      })),
    });
  });
  await expect.element(review).toBeVisible();
  await expect.element(page.getByText(/Waiting for a connection/)).not.toBeInTheDocument();
  await publish(frame(21, "input-resolved"));
  await expect.element(review).not.toBeInTheDocument();
  await page.getByRole("button", { name: /Build release/ }).click();
  await expect.element(page.getByText("Connection reset by peer")).toBeVisible();
  await page.getByRole("button", { name: "Settle thread" }).click();
  expect(calls.settle).toHaveBeenCalledWith({ environmentId: local, threadId });
});

it("filters by machine, project and status and guards cross-environment continue on 390px viewports", async () => {
  vi.clearAllMocks();
  const { innerWidth: width, innerHeight: height } = window;
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(width, height) };
  await page.viewport(390, 844);
  using stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  stack.defer(registry.mount(permission));
  calls.settle.mockResolvedValue(AsyncResult.success(undefined));

  const sharedProject = ProjectId.make("shared-proj");
  const docsProject = ProjectId.make("docs-proj");
  const missingProject = ProjectId.make("deleted-proj");
  const officeDocsThread = ThreadId.make("office-docs");
  const officeOrphanThread = ThreadId.make("office-orphan");

  registry.set(shell(local), {
    status: "live",
    snapshot: Option.some({
      snapshotSequence: 10,
      projects: [
        { id: sharedProject, title: "Quixotic" } as never,
        { id: docsProject, title: "Docs" } as never,
      ],
      threads: [
        {
          id: threadId,
          projectId: sharedProject,
          title: "Office build failed",
          updatedAt: when,
          pendingRuntimeRequest: null,
          status: "failed",
          latestRunId: localFailedRunId,
          lastError: "Local build error",
        } as OrchestrationV2ThreadShell,
        {
          id: officeDocsThread,
          projectId: docsProject,
          title: "Approve docs deploy",
          updatedAt: when,
          pendingRuntimeRequest: { id: requestId, kind: "command", createdAt: when },
          status: "running",
          latestRunId: null,
          lastError: null,
        } as OrchestrationV2ThreadShell,
        {
          id: officeOrphanThread,
          projectId: missingProject,
          title: "Orphaned task",
          updatedAt: when,
          pendingRuntimeRequest: null,
          status: "failed",
          latestRunId: null,
          lastError: "Missing project context",
        } as OrchestrationV2ThreadShell,
      ],
    }),
  });

  registry.set(shell(remote), {
    status: "live",
    snapshot: Option.some({
      snapshotSequence: 10,
      projects: [{ id: sharedProject, title: "Quixotic" } as never],
      threads: [
        {
          id: threadId,
          projectId: sharedProject,
          title: "Laptop build failed",
          updatedAt: when,
          pendingRuntimeRequest: null,
          status: "failed",
          latestRunId: remoteFailedRunId,
          lastError: "Remote socket closed",
        } as OrchestrationV2ThreadShell,
      ],
    }),
  });

  await using screen = await render(
    <RegistryContext value={registry}>
      <style>{appCss}</style>
      <InboxButton />
      <NeedsInputInbox />
    </RegistryContext>,
  );

  await screen.getByRole("button", { name: /Needs input/ }).click();
  expect(page.getByRole("dialog").element().scrollWidth).toBeLessThanOrEqual(390);
  await expect.element(page.getByRole("button", { name: /Office build failed/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Laptop build failed/ })).toBeVisible();

  const projectSelect = page.getByRole("combobox", { name: "Filter by project" });
  await projectSelect.click();
  await page.getByRole("option", { name: "Quixotic · laptop", exact: true }).click();
  await expect.element(page.getByRole("button", { name: /Laptop build failed/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /Office build failed/ }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /Orphaned task/ })).not.toBeInTheDocument();

  await projectSelect.click();
  await page.getByRole("option", { name: "No project", exact: true }).click();
  const orphanCard = page.getByRole("button", { name: /Orphaned task/ });
  await expect.element(orphanCard).toBeVisible();
  await orphanCard.click();
  await expect.element(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
  expect(calls.continueFailed).not.toHaveBeenCalled();
  await expect
    .element(page.getByRole("button", { name: /Laptop build failed/ }))
    .not.toBeInTheDocument();

  const machineSelect = page.getByRole("combobox", { name: "Filter by machine" });
  await machineSelect.click();
  await page.getByRole("option", { name: "office", exact: true }).click();
  await projectSelect.click();
  await page.getByRole("option", { name: "All projects", exact: true }).click();
  await expect.element(page.getByRole("button", { name: /Office build failed/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Approve docs deploy/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /Laptop build failed/ }))
    .not.toBeInTheDocument();

  await projectSelect.click();
  await page.getByRole("option", { name: "Docs", exact: true }).click();
  await page.getByRole("button", { name: /^Approval\b/ }).click();
  await expect.element(page.getByRole("button", { name: /Approve docs deploy/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /Office build failed/ }))
    .not.toBeInTheDocument();

  await machineSelect.click();
  await page.getByRole("option", { name: "laptop", exact: true }).click();
  await expect.element(projectSelect).toHaveTextContent("All projects");
  await page.getByRole("button", { name: /^Failed\b/ }).click();
  const laptopCard = page.getByRole("button", { name: /Laptop build failed/ });
  await laptopCard.click();
  await expect.element(page.getByText("Remote socket closed")).toBeVisible();

  const continueButton = page.getByRole("button", { name: "Continue", exact: true });
  const settleButton = page.getByRole("button", { name: "Settle thread", exact: true });
  expect(continueButton.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  expect(page.getByRole("dialog").element().scrollWidth).toBeLessThanOrEqual(390);

  await act(() => registry.set(permission, false));
  await continueButton.click();
  expect(calls.continueFailed).not.toHaveBeenCalled();
  await act(() => registry.set(permission, true));

  let resolveFirst!: (value: boolean) => void;
  calls.continueFailed.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        resolveFirst = resolve;
      }),
  );
  await continueButton.click();
  expect(calls.continueFailed).toHaveBeenCalledTimes(1);
  expect(calls.continueFailed).toHaveBeenCalledWith(
    { environmentId: remote, threadId },
    remoteFailedRunId,
  );
  const continuingButton = page.getByRole("button", { name: "Continuing…", exact: true });
  await expect.element(continuingButton).toBeDisabled();
  await expect.element(settleButton).toBeDisabled();

  await act(async () => {
    resolveFirst(false);
  });
  await expect.element(continueButton).toBeEnabled();
  calls.continueFailed.mockResolvedValueOnce(true);
  await continueButton.click();
  expect(calls.continueFailed).toHaveBeenCalledTimes(2);
  expect(calls.continueFailed).toHaveBeenLastCalledWith(
    { environmentId: remote, threadId },
    remoteFailedRunId,
  );
  await expect.element(continueButton).toBeDisabled();

  await act(() =>
    registry.set(shell(remote), { ...registry.get(shell(remote)), status: "cached" }),
  );
  await expect.element(laptopCard).not.toBeInTheDocument();
  await expect.element(machineSelect).toHaveTextContent("laptop (offline)");
  await expect.element(page.getByText(/Waiting for a connection to laptop/)).toBeVisible();

  await machineSelect.click();
  await page.getByRole("option", { name: "office", exact: true }).click();
  await expect.element(page.getByText(/Waiting for a connection/)).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /Office build failed/ })).toBeVisible();
});
