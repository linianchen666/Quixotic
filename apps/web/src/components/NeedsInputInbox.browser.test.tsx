import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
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
  subscribe: vi.fn(),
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
  await expect.element(page.getByText("Shared · office", { exact: true })).toBeVisible();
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
