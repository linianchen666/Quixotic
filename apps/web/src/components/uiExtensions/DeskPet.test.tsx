import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { DeskPet, type DeskPetPhase } from "./DeskPet";

vi.mock(import("gt-react"), async (original) => {
  const gt = await original();
  return { ...gt, useGT: () => gt.gtFallback, useMessages: () => gt.mFallback };
});

function draw(phase: DeskPetPhase, activeSubagents: number | null) {
  return renderToStaticMarkup(<DeskPet phase={phase} activeSubagents={activeSubagents} />);
}

describe("desk pet", () => {
  it.each([
    ["idle", "Idle"],
    ["working", "Working"],
    ["waiting", "Waiting"],
    ["error", "Error"],
    ["offline", "Offline"],
  ] as const)(
    "gives %s a readable label without adding a live announcement or a control",
    (phase, label) => {
      const output = draw(phase, null);
      expect(output).toContain(`>${label}</span>`);
      expect(output).toContain('aria-hidden="true"');
      expect(output).not.toMatch(/aria-live|role="(?:alert|status)"|tabindex|<button|<a\b/i);
      expect(output).not.toContain("subagent");
    },
  );

  it("only shows positive projected counts and suppresses stale offline counts", () => {
    expect(draw("working", 0)).not.toContain("subagent");
    expect(draw("working", 1)).toContain(">1 subagent</span>");
    expect(draw("idle", 3)).toContain(">3 subagents</span>");
    expect(draw("offline", 3)).not.toContain("subagent");
  });
});
