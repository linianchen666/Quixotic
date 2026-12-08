import type { ProviderThreadId, TurnTokenUsage } from "@t3tools/contracts";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveComposerContextMetrics,
  latestProviderTurnDetailedUsage,
} from "./composerContextBadge.logic";

function makeSnapshot(overrides: Partial<ContextWindowSnapshot> = {}): ContextWindowSnapshot {
  return {
    usedTokens: 83_133,
    totalProcessedTokens: null,
    maxTokens: 1_048_576,
    remainingTokens: 965_443,
    usedPercentage: (83_133 / 1_048_576) * 100,
    remainingPercentage: 100 - (83_133 / 1_048_576) * 100,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    reasoningOutputTokens: null,
    lastUsedTokens: null,
    lastInputTokens: null,
    lastCachedInputTokens: null,
    lastOutputTokens: null,
    lastReasoningOutputTokens: null,
    toolUses: null,
    durationMs: null,
    compactsAutomatically: null,
    autoCompactThreshold: null,
    cost: null,
    updatedAt: "2026-12-07T17:19:08.884Z",
    ...overrides,
  };
}

describe("composerContextBadge.logic", () => {
  it("computes context percentage, tone, and cache hit rate from turnTokenUsage", () => {
    const turnUsage: TurnTokenUsage = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 2_427_048,
      cachedInputTokens: 2_405_327,
      outputTokens: 6_922,
    };

    const metrics = deriveComposerContextMetrics(makeSnapshot(), turnUsage);
    expect(metrics.usedTokens).toBe(83_133);
    expect(metrics.maxTokens).toBe(1_048_576);
    expect(metrics.usedPercent).toBe(8);
    expect(metrics.remainingTokens).toBe(965_443);
    expect(metrics.tone).toBeNull();
    expect(metrics.cacheHitPercent).toBe(99);
    expect(metrics.lastTurnOutputTokens).toBe(6_922);
  });

  it("raises warning and error tones at 80% and 90% thresholds", () => {
    expect(
      deriveComposerContextMetrics(
        makeSnapshot({ usedTokens: 82_000, maxTokens: 100_000, usedPercentage: 82 }),
      ).tone,
    ).toBe("warning");
    expect(
      deriveComposerContextMetrics(
        makeSnapshot({ usedTokens: 92_000, maxTokens: 100_000, usedPercentage: 92 }),
      ).tone,
    ).toBe("error");
  });

  it("falls back to snapshot cachedInputTokens when turnTokenUsage is absent", () => {
    const metrics = deriveComposerContextMetrics(
      makeSnapshot({
        lastInputTokens: 50_000,
        lastCachedInputTokens: 40_000,
        lastOutputTokens: 1_500,
      }),
      null,
    );
    expect(metrics.cacheHitPercent).toBe(80);
    expect(metrics.lastTurnOutputTokens).toBe(1_500);
  });

  it("handles missing maxTokens gracefully", () => {
    const metrics = deriveComposerContextMetrics(
      makeSnapshot({
        usedTokens: 12_000,
        maxTokens: null,
        usedPercentage: null,
        remainingTokens: null,
        remainingPercentage: null,
      }),
    );
    expect(metrics.usedPercent).toBeNull();
    expect(metrics.remainingTokens).toBeNull();
    expect(metrics.tone).toBeNull();
  });

  it("selects the latest turnTokenUsage belonging to the active provider thread", () => {
    const threadA = "pt-a" as ProviderThreadId;
    const threadB = "pt-b" as ProviderThreadId;
    const usageA: TurnTokenUsage = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 10_000,
      cachedInputTokens: 8_000,
      outputTokens: 500,
    };
    const usageB: TurnTokenUsage = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 20_000,
      cachedInputTokens: 5_000,
      outputTokens: 900,
    };
    const turns = [
      { providerThreadId: threadA, turnTokenUsage: usageA },
      { providerThreadId: threadB, turnTokenUsage: usageB },
      { providerThreadId: threadA, turnTokenUsage: undefined },
    ];
    expect(latestProviderTurnDetailedUsage(turns, threadA)).toEqual(usageA);
    expect(latestProviderTurnDetailedUsage(turns, threadB)).toEqual(usageB);
  });
});
