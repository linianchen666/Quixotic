import { expect, it } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { DeskPet } from "./DeskPet";

it("shows status changes without movement or pointer capture when reduced motion is enabled", async () => {
  const session = cdp();
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  try {
    await using screen = await render(<DeskPet phase="working" activeSubagents={2} />);
    await expect.element(screen.getByText("Working")).toBeVisible();
    await expect.element(screen.getByText("2 subagents")).toBeVisible();
    const bird = screen.container.querySelector("svg")!;
    expect(bird.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(getComputedStyle(bird).animationName).toBe("none");
    expect(getComputedStyle(bird).pointerEvents).toBe("none");

    await screen.rerender(<DeskPet phase="offline" activeSubagents={2} />);
    await expect.element(screen.getByText("Offline")).toBeVisible();
    await expect.element(screen.getByText("2 subagents")).not.toBeInTheDocument();
  } finally {
    await session.send("Emulation.setEmulatedMedia", { features: [] });
  }
});
