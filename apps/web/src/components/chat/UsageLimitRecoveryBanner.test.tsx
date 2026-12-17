import { RunId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { CHATGPT_USAGE_LIMIT_CODE } from "@t3tools/shared/usageLimits";
import { isValidElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { usageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

const stoppedAt = new Date(2026, 9, 20, 12, 0);

function bannerItem(resetAt: Date, timestampFormat: TimestampFormat = "24-hour") {
  return usageLimitRecoveryBannerItem({
    runId: RunId.make("run-1"),
    errorCode: null,
    resetAt: resetAt.toISOString(),
    stoppedAt: stoppedAt.toISOString(),
    settled: false,
    requestPending: false,
    snoozedUntil: null,
    recovery: null,
    timestampFormat,
    onChange: async () => {},
  });
}

describe("usageLimitRecoveryBannerItem", () => {
  it.each([
    ["12-hour", "Resets 5:30 PM"],
    ["24-hour", "Resets 17:30"],
  ] as const)("formats a same-day reset with the %s setting", (timestampFormat, expected) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerItem(new Date(2026, 9, 20, 17, 30), timestampFormat).description).toBe(expected);
  });

  it("names the day when the reset is tomorrow", () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerItem(new Date(2026, 9, 21, 17, 30)).description).toBe("Resets tomorrow at 17:30");
  });

  it("uses past-tense copy after the reset time has passed", () => {
    const resetAt = new Date(2026, 9, 20, 15, 0);
    {
      using _before = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 14, 57).getTime());
      expect(bannerItem(resetAt).description).toBe("Resets 15:00");
    }
    {
      using _after = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 9, 20, 15, 14).getTime());
      expect(bannerItem(resetAt).description).toBe("Reset 15:00");
    }
  });

  it("keeps Resumes copy until a later snooze wake time, then falls back to Reset", () => {
    const resetAt = new Date(2026, 9, 20, 15, 0);
    const snoozedUntil = new Date(2026, 9, 20, 16, 0);
    const runId = RunId.make("run-1");
    const makeScheduled = () =>
      usageLimitRecoveryBannerItem({
        runId,
        errorCode: null,
        resetAt: resetAt.toISOString(),
        stoppedAt: stoppedAt.toISOString(),
        settled: false,
        requestPending: false,
        snoozedUntil: snoozedUntil.toISOString(),
        recovery: {
          runId,
          resetAt: resetAt.toISOString(),
          autoResume: true,
        },
        timestampFormat: "24-hour",
        onChange: async () => {},
      });
    {
      using _between = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 15, 14).getTime());
      expect(makeScheduled().description).toBe("Resumes 16:00");
    }
    {
      using _afterSnooze = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 16, 5).getTime());
      expect(makeScheduled().description).toBe("Reset 15:00");
    }
  });

  it("adds a Switch account action while preserving wait-for-reset and ChatGPT notices", () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    const resetAt = new Date(2026, 9, 20, 17, 30).toISOString();
    const collectChildren = (node: ReactNode): ReactNode[] => {
      if (node == null || typeof node === "boolean") return [];
      if (Array.isArray(node)) return node.flatMap(collectChildren);
      if (isValidElement<{ children?: ReactNode }>(node)) {
        return [node, ...collectChildren(node.props.children)];
      }
      return [node];
    };
    const onSwitchAccount = vi.fn();

    const standard = usageLimitRecoveryBannerItem({
      runId: RunId.make("run-1"),
      errorCode: null,
      resetAt,
      stoppedAt: stoppedAt.toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: null,
      recovery: null,
      timestampFormat: "24-hour",
      onSwitchAccount,
      onChange: async () => {},
    });
    const standardNodes = collectChildren(standard.actions);
    expect(standard.description).toBe("Resets 17:30");
    expect(standardNodes).toContain("Switch account");
    expect(
      standardNodes.some(
        (node) =>
          isValidElement(node) &&
          typeof node.type === "function" &&
          node.type.name === "RecoveryActions",
      ),
    ).toBe(true);

    const noResetTime = usageLimitRecoveryBannerItem({
      runId: RunId.make("run-2"),
      errorCode: null,
      resetAt: null,
      stoppedAt: stoppedAt.toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: null,
      recovery: null,
      timestampFormat: "24-hour",
      onSwitchAccount,
      onChange: async () => {},
    });
    expect(noResetTime.description).toBe("Reset time unavailable; retry manually");
    expect(collectChildren(noResetTime.actions)).toContain("Switch account");

    const chatGpt = usageLimitRecoveryBannerItem({
      runId: RunId.make("run-3"),
      errorCode: CHATGPT_USAGE_LIMIT_CODE,
      resetAt,
      stoppedAt: stoppedAt.toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: null,
      recovery: null,
      timestampFormat: "24-hour",
      onSwitchAccount,
      onChange: async () => {},
    });
    expect(chatGpt.title).toBe("ChatGPT usage limit reached");
    expect(collectChildren(chatGpt.actions)).toContain("Switch account");
  });
});
