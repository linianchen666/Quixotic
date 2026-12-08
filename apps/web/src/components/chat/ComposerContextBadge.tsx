import type { TurnTokenUsage } from "@t3tools/contracts";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { useGT, useLocale, useMessages } from "gt-react";
import { memo } from "react";

import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { deriveComposerContextMetrics } from "./composerContextBadge.logic";

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export const ComposerContextBadge = memo(function ComposerContextBadge({
  usage,
  latestTurnUsage,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly latestTurnUsage?: TurnTokenUsage | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const metrics = deriveComposerContextMetrics(usage, latestTurnUsage);
  const usedLabel = formatContextWindowTokens(metrics.usedTokens);
  const maxLabel = metrics.maxTokens !== null ? formatContextWindowTokens(metrics.maxTokens) : null;
  const ringOffset =
    metrics.usedPercent !== null
      ? RING_CIRCUMFERENCE * (1 - Math.max(0, Math.min(100, metrics.usedPercent)) / 100)
      : RING_CIRCUMFERENCE;
  const toneClass =
    metrics.tone === "error"
      ? "text-destructive"
      : metrics.tone === "warning"
        ? "text-warning"
        : "text-muted-foreground/85 hover:text-foreground";
  const ringStrokeClass =
    metrics.tone === "error"
      ? "stroke-destructive"
      : metrics.tone === "warning"
        ? "stroke-warning"
        : "stroke-current";
  const ariaLabel =
    metrics.usedPercent !== null
      ? gt("Context: {used}% used", { used: metrics.usedPercent })
      : gt("Context: {usedTokens} tokens used", { usedTokens: usedLabel });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-chat-composer-context-badge="true"
            aria-label={ariaLabel}
            className={cn(
              "inline-flex h-7 shrink-0 cursor-default items-center gap-1.5 rounded-(--control-radius) px-1.5 text-xs tabular-nums transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              toneClass,
            )}
          />
        }
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          aria-hidden="true"
          className="size-3.5 shrink-0 -rotate-90"
        >
          <circle
            cx="7"
            cy="7"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="1.6"
            className="stroke-foreground/15"
          />
          {metrics.usedPercent !== null ? (
            <circle
              cx="7"
              cy="7"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={ringOffset}
              className={ringStrokeClass}
            />
          ) : null}
        </svg>
        {metrics.usedPercent !== null ? (
          <span>
            <span>{metrics.usedPercent}%</span>
            {maxLabel !== null ? (
              <span className="hidden text-muted-foreground/75 sm:inline">
                {" "}
                · {usedLabel}/{maxLabel}
              </span>
            ) : null}
          </span>
        ) : (
          <span>{usedLabel}</span>
        )}
      </TooltipTrigger>
      <TooltipPopup side="top" align="start">
        <div className="grid gap-0.5 text-xs">
          <span className="font-medium text-foreground">{ariaLabel}</span>
          {metrics.maxTokens !== null ? (
            <span className="text-muted-foreground tabular-nums">
              {gt("{used} of {max} tokens", {
                used: metrics.usedTokens.toLocaleString(locale),
                max: metrics.maxTokens.toLocaleString(locale),
              })}
            </span>
          ) : null}
          {metrics.autoCompactThreshold !== null ? (
            <span className="text-muted-foreground">
              {formatContextWindowCompactionMessage(metrics.autoCompactThreshold, m)}
            </span>
          ) : null}
          {metrics.cacheHitPercent !== null || metrics.lastTurnOutputTokens !== null ? (
            <span className="text-muted-foreground tabular-nums">
              {[
                metrics.cacheHitPercent !== null
                  ? `${gt("Cache hit")}: ${metrics.cacheHitPercent}%`
                  : null,
                metrics.lastTurnOutputTokens !== null
                  ? `${gt("Output")}: ${formatContextWindowTokens(metrics.lastTurnOutputTokens)}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
});
