import {
  EnvironmentId,
  RunId,
  ThreadId,
  type OrchestrationV2SessionWatchdogState,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { fakeTimers, render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import {
  useSessionWatchdogBannerItem,
  type SessionWatchdogBannerProps,
} from "./SessionWatchdogBanner";
import { SessionWatchdogControl } from "./SessionWatchdogControl";
import "~/index.css";

const FIXED_NOW = Date.parse("2026-04-01T10:00:00.000Z");
// oxlint-disable-next-line shadcn/no-unknown-classes -- lastErrorClass is a domain enum, not a CSS class
const PROVIDER_ERROR_KIND = "provider_error" as const;
// oxlint-disable-next-line shadcn/no-unknown-classes -- lastErrorClass is a domain enum, not a CSS class
const USAGE_LIMIT_ERROR_KIND = "usage_limit" as const;

const threadRef = {
  environmentId: EnvironmentId.make("env-remote"),
  threadId: ThreadId.make("thread-watchdog"),
};
const expectedRunId = RunId.make("run-failed-watchdog");

function BannerHarness(props: SessionWatchdogBannerProps) {
  const item = useSessionWatchdogBannerItem(props);
  return <ComposerBannerStack items={item ? [item] : []} />;
}

it("toggles per-session automatic recovery, shows retry countdown, and hides on legacy servers", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(FIXED_NOW);
  const onToggle = vi.fn(async () => {});
  const initialState: OrchestrationV2SessionWatchdogState = {
    enabled: false,
    attempt: 0,
    nextAttemptAt: null,
  };
  await using screen = await render(
    <SessionWatchdogControl
      supported
      state={initialState}
      saving={false}
      canConfigure
      onToggle={onToggle}
    />,
  );

  const button = screen.getByRole("button", { name: "Automatic session recovery" });
  await expect.element(button).toHaveAttribute("aria-pressed", "false");
  await expect.element(button).toHaveTextContent("Auto-recover");
  await button.click();
  expect(onToggle).toHaveBeenLastCalledWith(true);

  await screen.rerender(
    <SessionWatchdogControl
      supported
      state={{ enabled: true, attempt: 1, nextAttemptAt: FIXED_NOW + 15_000 }}
      saving={false}
      canConfigure
      onToggle={onToggle}
    />,
  );
  await expect.element(button).toHaveAttribute("aria-pressed", "true");
  await expect.element(button.getByText(/Retry in \d+s/)).toBeVisible();

  await screen.rerender(
    <SessionWatchdogControl
      supported
      state={{ enabled: true, attempt: 0, nextAttemptAt: null }}
      saving={false}
      canConfigure={false}
      onToggle={onToggle}
    />,
  );
  await expect.element(button).toBeDisabled();

  await screen.rerender(
    <SessionWatchdogControl
      supported={false}
      state={initialState}
      saving={false}
      canConfigure
      onToggle={onToggle}
    />,
  );
  await expect.element(button).not.toBeInTheDocument();
});

it("offers immediate recovery on failed threads even when auto-recover is off, without stealing approvals or bypassing usage limits", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(FIXED_NOW);
  const onContinueNow = vi.fn(async () => true);
  const onToggleWatchdog = vi.fn(async () => {});

  const baseProps: SessionWatchdogBannerProps = {
    threadRef,
    expectedRunId,
    supported: true,
    threadStatus: "failed",
    lastErrorClass: PROVIDER_ERROR_KIND,
    usageLimitResetAt: null,
    activeRunId: null,
    requestPending: false,
    settled: false,
    stopRequested: false,
    backgroundWake: false,
    watchdog: { enabled: false, attempt: 0, nextAttemptAt: null },
    watchdogSaving: false,
    canConfigureWatchdog: true,
    canContinueFailedThread: true,
    onToggleWatchdog,
    onContinueNow,
  };

  await using screen = await render(<BannerHarness {...baseProps} />);
  const continueButton = screen.getByRole("button", { name: "Continue now" });
  await continueButton.click();
  expect(onContinueNow).toHaveBeenCalledWith(threadRef, expectedRunId);

  // Missing expectedRunId hides immediate recovery.
  await screen.rerender(<BannerHarness {...baseProps} expectedRunId={null} />);
  await expect
    .element(screen.getByRole("button", { name: "Continue now" }))
    .not.toBeInTheDocument();

  // Scheduled retry banner shows countdown and allows turning off auto-recover.
  await screen.rerender(
    <BannerHarness
      {...baseProps}
      watchdog={{ enabled: true, attempt: 2, nextAttemptAt: FIXED_NOW + 25_000 }}
    />,
  );
  await expect.element(screen.getByText("Automatic recovery scheduled")).toBeVisible();
  await expect.element(screen.getByText(/Retry #3 in \d+s/)).toBeVisible();
  await screen.getByRole("button", { name: "Turn off" }).click();
  expect(onToggleWatchdog).toHaveBeenLastCalledWith(false);

  // Scheduled retry with missing expectedRunId keeps countdown/Turn off, without Continue now.
  await screen.rerender(
    <BannerHarness
      {...baseProps}
      expectedRunId={null}
      watchdog={{ enabled: true, attempt: 2, nextAttemptAt: FIXED_NOW + 25_000 }}
    />,
  );
  await expect.element(screen.getByText("Automatic recovery scheduled")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Continue now" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Turn off" })).toBeVisible();

  // Pending approval / active run hides immediate recovery.
  await screen.rerender(<BannerHarness {...baseProps} requestPending />);
  await expect
    .element(screen.getByRole("button", { name: "Continue now" }))
    .not.toBeInTheDocument();

  // Future usage limit reset does not offer Continue now.
  await screen.rerender(
    <BannerHarness
      {...baseProps}
      lastErrorClass={USAGE_LIMIT_ERROR_KIND}
      usageLimitResetAt={new Date(FIXED_NOW + 300_000).toISOString()}
    />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Continue now" }))
    .not.toBeInTheDocument();

  // Legacy server hides the banner completely.
  await screen.rerender(<BannerHarness {...baseProps} supported={false} />);
  await expect
    .element(screen.getByRole("button", { name: "Continue now" }))
    .not.toBeInTheDocument();
});

it("updates countdown per second across deadline changes and cancellation, and allows retry after failed continue", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(FIXED_NOW);
  const onToggle = vi.fn(async () => {});

  await using controlScreen = await render(
    <SessionWatchdogControl
      supported
      state={{ enabled: true, attempt: 0, nextAttemptAt: null }}
      saving={false}
      canConfigure
      onToggle={onToggle}
    />,
  );
  const controlButton = controlScreen.getByRole("button", { name: "Automatic session recovery" });
  await expect.element(controlButton).toHaveTextContent("Auto-recover on");

  // Empty -> active deadline.
  await controlScreen.rerender(
    <SessionWatchdogControl
      supported
      state={{ enabled: true, attempt: 1, nextAttemptAt: FIXED_NOW + 15_000 }}
      saving={false}
      canConfigure
      onToggle={onToggle}
    />,
  );
  await expect.element(controlButton).toHaveTextContent("Retry in 15s");

  // Per-second tick.
  await vi.advanceTimersByTimeAsync(2_000);
  await expect.element(controlButton).toHaveTextContent("Retry in 13s");

  // Switch deadline to a new target.
  await controlScreen.rerender(
    <SessionWatchdogControl
      supported
      state={{ enabled: true, attempt: 2, nextAttemptAt: FIXED_NOW + 45_000 }}
      saving={false}
      canConfigure
      onToggle={onToggle}
    />,
  );
  await expect.element(controlButton).toHaveTextContent("Retry in 43s");

  // Advance past the deadline.
  await vi.advanceTimersByTimeAsync(43_000);
  await expect.element(controlButton).toHaveTextContent("Retrying...");

  // Cancel deadline back to null.
  await controlScreen.rerender(
    <SessionWatchdogControl
      supported
      state={{ enabled: true, attempt: 0, nextAttemptAt: null }}
      saving={false}
      canConfigure
      onToggle={onToggle}
    />,
  );
  await expect.element(controlButton).toHaveTextContent("Auto-recover on");

  // Banner Continue now releases after failure so the user can retry.
  const onContinueNow = vi.fn<SessionWatchdogBannerProps["onContinueNow"]>();
  let resolveFirst!: (value: boolean) => void;
  onContinueNow
    .mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFirst = resolve;
        }),
    )
    .mockResolvedValueOnce(true);

  const bannerProps: SessionWatchdogBannerProps = {
    threadRef,
    expectedRunId,
    supported: true,
    threadStatus: "failed",
    lastErrorClass: PROVIDER_ERROR_KIND,
    usageLimitResetAt: null,
    activeRunId: null,
    requestPending: false,
    settled: false,
    stopRequested: false,
    backgroundWake: false,
    watchdog: { enabled: false, attempt: 0, nextAttemptAt: null },
    watchdogSaving: false,
    canConfigureWatchdog: true,
    canContinueFailedThread: true,
    onToggleWatchdog: vi.fn(async () => {}),
    onContinueNow,
  };

  await using bannerScreen = await render(<BannerHarness {...bannerProps} />);
  const continueButton = bannerScreen.getByRole("button", { name: "Continue now" });
  await continueButton.click();
  await expect.element(bannerScreen.getByRole("button", { name: "Continuing..." })).toBeDisabled();
  expect(onContinueNow).toHaveBeenCalledTimes(1);

  resolveFirst(false);
  await expect.element(bannerScreen.getByRole("button", { name: "Continue now" })).toBeEnabled();

  await bannerScreen.getByRole("button", { name: "Continue now" }).click();
  expect(onContinueNow).toHaveBeenCalledTimes(2);
});
