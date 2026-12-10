import { msg, useGT, useMessages } from "gt-react";

import "./DeskPet.css";

const phases = {
  idle: { label: msg("Idle"), color: "text-muted-foreground" },
  working: { label: msg("Working"), color: "text-info" },
  waiting: { label: msg("Waiting"), color: "text-warning" },
  error: { label: msg("Error"), color: "text-destructive" },
  offline: { label: msg("Offline"), color: "text-muted-foreground" },
};

export type DeskPetPhase = keyof typeof phases;

export function DeskPet(props: { phase: DeskPetPhase; activeSubagents: number | null }) {
  const gt = useGT();
  const messages = useMessages();
  const { phase, activeSubagents } = props;
  const { label, color } = phases[phase];
  const showFlock = phase !== "offline" && activeSubagents !== null && activeSubagents > 0;

  return (
    <div
      data-desk-pet={phase}
      className="pointer-events-none flex min-w-0 items-center justify-end gap-1.5 px-2 text-xs text-muted-foreground select-none"
    >
      <svg
        aria-hidden="true"
        focusable="false"
        viewBox="0 0 40 28"
        className={`h-7 w-10 shrink-0 ${color}`}
      >
        <g fill="currentColor" strokeLinejoin="round">
          <path d="m2 11 15 5-5 5Z" fillOpacity=".6" />
          <path d="m10 16 11-8 9 8-8 9Z" />
          <path
            d={phase === "working" ? "m11 4 14 10-12 6Z" : "m10 14 15 1-7 7Z"}
            fill="var(--background)"
            fillOpacity=".55"
          />
          <path d="m20 14 7-12 6 8-4 9Z" />
          <path d="m32 8 7 5-8-1Z" fillOpacity=".7" />
          {phase === "idle" || phase === "offline" ? (
            <path d="m27 9 2 1 2-1" fill="none" stroke="var(--background)" strokeWidth="1.5" />
          ) : (
            <circle cx="29" cy="8.8" r="1.1" fill="var(--background)" />
          )}
          <path d="m18 23-1 3m6-3 1 3" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </g>
      </svg>
      <span>{messages(label)}</span>
      {showFlock ? (
        <span className="border-s border-border ps-1.5 tabular-nums">
          {gt("{count, plural, one {{count} subagent} other {{count} subagents}}", {
            count: activeSubagents,
          })}
        </span>
      ) : null}
    </div>
  );
}
