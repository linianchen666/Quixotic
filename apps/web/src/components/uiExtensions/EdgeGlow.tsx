import { useState } from "react";

import { cn } from "~/lib/utils";
import "./edgeGlow.css";

type Attention = "approval" | "input" | "error";
type RunPhase = "active" | "completed" | "other";

const tint = {
  approval: "text-warning",
  input: "text-info",
  error: "text-destructive",
} satisfies Record<Attention, string>;

const rim =
  "pointer-events-none absolute inset-0 z-20 select-none border border-current/40 inset-shadow-[0_0_14px_-4px_currentColor] forced-colors:hidden";

function CompletionPulse({ phase, muted }: { phase: RunPhase; muted: boolean }) {
  // Do not replay old results when opening a thread, enabling the feature or reconnecting.
  const [observed, setObserved] = useState({ phase, completedHere: false });
  if (observed.phase !== phase) {
    setObserved({ phase, completedHere: observed.phase === "active" && phase === "completed" });
  }
  if (!observed.completedHere) return null;
  return (
    <div
      aria-hidden="true"
      data-edge-glow="completed"
      className={cn(rim, "quixotic-edge-glow-completed text-success", muted && "invisible")}
    />
  );
}

export function EdgeGlow(props: {
  attention: Attention | null;
  runId: string | null;
  runPhase: RunPhase;
}) {
  return (
    <>
      {props.attention !== null ? (
        <div
          aria-hidden="true"
          data-edge-glow={props.attention}
          className={cn(rim, tint[props.attention])}
        />
      ) : null}
      {props.runId !== null ? (
        <CompletionPulse
          key={props.runId}
          phase={props.runPhase}
          muted={props.attention !== null}
        />
      ) : null}
    </>
  );
}
