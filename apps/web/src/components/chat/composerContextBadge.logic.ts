import type {
  OrchestrationV2ProviderTurn,
  ProviderThreadId,
  TurnTokenUsage,
} from "@t3tools/contracts";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";

export type ComposerContextTone = "error" | "warning" | null;

export interface ComposerContextMetrics {
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  readonly usedPercent: number | null;
  readonly remainingTokens: number | null;
  readonly autoCompactThreshold: number | null;
  readonly tone: ComposerContextTone;
  readonly cacheHitPercent: number | null;
  readonly lastTurnOutputTokens: number | null;
}

export function latestProviderTurnDetailedUsage(
  turns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "turnTokenUsage">>,
  activeProviderThreadId?: ProviderThreadId | null,
): TurnTokenUsage | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (!turn?.turnTokenUsage) continue;
    if (activeProviderThreadId != null && turn.providerThreadId !== activeProviderThreadId) {
      continue;
    }
    return turn.turnTokenUsage;
  }
  return null;
}

function computeCacheHitPercent(
  cachedInputTokens: number | null | undefined,
  inputTokens: number | null | undefined,
): number | null {
  if (
    cachedInputTokens == null ||
    inputTokens == null ||
    !Number.isFinite(cachedInputTokens) ||
    !Number.isFinite(inputTokens) ||
    inputTokens <= 0 ||
    cachedInputTokens < 0
  ) {
    return null;
  }
  return Math.round(Math.max(0, Math.min(100, (cachedInputTokens / inputTokens) * 100)));
}

export function deriveComposerContextMetrics(
  usage: ContextWindowSnapshot,
  latestTurnUsage?: TurnTokenUsage | null,
): ComposerContextMetrics {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const usedPercent =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : maxTokens !== null
        ? Math.round(Math.max(0, Math.min(100, (usage.usedTokens / maxTokens) * 100)))
        : null;
  const remainingTokens =
    usage.remainingTokens !== null
      ? usage.remainingTokens
      : maxTokens !== null
        ? Math.max(0, Math.round(maxTokens - usage.usedTokens))
        : null;
  const tone: ComposerContextTone =
    usedPercent === null
      ? null
      : usedPercent >= 90
        ? "error"
        : usedPercent >= 80
          ? "warning"
          : null;

  const cacheHitPercent =
    computeCacheHitPercent(latestTurnUsage?.cachedInputTokens, latestTurnUsage?.inputTokens) ??
    computeCacheHitPercent(usage.lastCachedInputTokens, usage.lastInputTokens) ??
    computeCacheHitPercent(usage.cachedInputTokens, usage.inputTokens);

  const rawOutputTokens =
    latestTurnUsage?.outputTokens ?? usage.lastOutputTokens ?? usage.outputTokens ?? null;
  const lastTurnOutputTokens =
    rawOutputTokens !== null && Number.isFinite(rawOutputTokens) && rawOutputTokens > 0
      ? rawOutputTokens
      : null;

  return {
    usedTokens: usage.usedTokens,
    maxTokens,
    usedPercent,
    remainingTokens,
    autoCompactThreshold:
      usage.autoCompactThreshold != null && usage.autoCompactThreshold > 0
        ? usage.autoCompactThreshold
        : null,
    tone,
    cacheHitPercent,
    lastTurnOutputTokens,
  };
}
