import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { StarIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { cn } from "~/lib/utils";

type Choice = Extract<ProviderOptionDescriptor, { type: "select" }>["options"][number];

export function ComposerEffortSlider(props: {
  label: string;
  choices: ReadonlyArray<Choice>;
  selectedIndex: number;
  onPick: (id: string) => void;
}) {
  const gt = useGT();
  const id = useId();
  const rangeRef = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState<{ pointerId: number; choiceId: string } | null>(null);
  const { choices } = props;
  const previewIndex = drag ? choices.findIndex((choice) => choice.id === drag.choiceId) : -1;
  const selectedIndex = previewIndex < 0 ? props.selectedIndex : previewIndex;
  const selected = choices[selectedIndex];
  if (!selected) return null;
  return (
    <div className="min-w-0 px-1 py-1">
      <div className="relative">
        <input
          ref={rangeRef}
          type="range"
          min={0}
          max={choices.length - 1}
          step={1}
          value={selectedIndex}
          data-effort-row
          data-effort-level={selected.label}
          data-effort-slider
          aria-label={props.label}
          aria-valuetext={selected.label}
          aria-orientation="vertical"
          aria-describedby={
            [selected.description && `${id}-description`, selected.isDefault && `${id}-default`]
              .filter(Boolean)
              .join(" ") || undefined
          }
          className="absolute start-0 top-2.5 h-[calc(100%-1.25rem)] w-9 cursor-pointer rounded-sm accent-primary [direction:rtl] [writing-mode:vertical-lr] focus-visible:outline-2 focus-visible:outline-ring"
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            setDrag({ pointerId: event.pointerId, choiceId: selected.id });
          }}
          onChange={(event) => {
            const choice = choices[event.currentTarget.valueAsNumber];
            if (!choice) return;
            if (drag) setDrag({ pointerId: drag.pointerId, choiceId: choice.id });
            else if (choice.id !== selected.id) props.onPick(choice.id);
          }}
          onPointerUp={(event) => {
            if (drag?.pointerId !== event.pointerId) return;
            const choice = choices[event.currentTarget.valueAsNumber];
            setDrag(null);
            if (choice && choice.id !== choices[props.selectedIndex]?.id) props.onPick(choice.id);
          }}
          onLostPointerCapture={(event) => {
            if (drag?.pointerId === event.pointerId) setDrag(null);
          }}
        />
        <div className="ms-9 flex min-w-0 flex-col-reverse">
          {choices.map((choice, index) => (
            <button
              key={choice.id}
              type="button"
              tabIndex={-1}
              aria-pressed={index === selectedIndex}
              className={cn(
                "flex h-9 min-w-0 cursor-pointer items-center justify-between gap-1 rounded-sm px-1.5 text-start text-sm hover:bg-foreground/[0.09]",
                index === selectedIndex ? "bg-primary/10 font-medium" : "text-muted-foreground",
              )}
              onClick={() => {
                if (index !== selectedIndex) props.onPick(choice.id);
                rangeRef.current?.focus({ preventScroll: true });
              }}
            >
              <span className="truncate">{choice.label}</span>
              <StarIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 fill-current text-primary motion-safe:transition-opacity motion-safe:duration-200"
                style={{
                  opacity: index === selectedIndex ? 0.4 + (0.6 * index) / (choices.length - 1) : 0,
                }}
              />
            </button>
          ))}
        </div>
      </div>
      {selected.isDefault ? (
        <p id={`${id}-default`} className="mt-1 px-1.5 text-xs text-muted-foreground">
          {gt("Default", { $context: "marks the default option" })}
        </p>
      ) : null}
      {selected.description ? (
        <p id={`${id}-description`} className="mt-1 px-1.5 text-xs text-muted-foreground">
          {selected.description}
        </p>
      ) : null}
    </div>
  );
}
