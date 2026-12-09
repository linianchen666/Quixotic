import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { deriveProviderInstanceEntries } from "~/providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { act, render } from "../../../test/render";
import {
  getUiExtensionEnabled,
  setUiExtensionEnabled,
} from "../uiExtensions/useUiExtensionEnabled";
import { ComposerEffortColumn, describeComposerEffort } from "./ComposerModelEffort";
import type { TraitsSelectionInput } from "./TraitsPicker";

// Shaped like Devin over ACP: its session mode comes first, and its reasoning id is its own.
const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "fusion",
    name: "Fusion (Claude Opus 5.5 Medium + SWE-2 High)",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "mode",
          label: "Session Mode",
          type: "select",
          currentValue: "bypass",
          options: [
            { id: "code", label: "Code" },
            { id: "plan", label: "Plan" },
            { id: "bypass", label: "Bypass Permissions" },
          ],
        },
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue: "medium",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "speed",
          label: "Speed",
          type: "select",
          currentValue: "standard",
          options: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
        },
        { id: "auto_approve", label: "Auto-approve tools", type: "boolean", currentValue: false },
      ],
    }),
  },
];

function traitsInput(
  modelOptions: ReadonlyArray<ProviderOptionSelection>,
  onModelOptionsChange: (next: ReadonlyArray<ProviderOptionSelection> | undefined) => void,
): TraitsSelectionInput {
  return {
    provider: ProviderDriverKind.make("acpRegistry"),
    instanceId: ProviderInstanceId.make("devin"),
    models,
    model: "fusion",
    modelOptions,
    onModelOptionsChange,
  };
}

function Column(props: {
  docked?: boolean;
  onSave?: (next: ReadonlyArray<ProviderOptionSelection> | undefined) => void;
}) {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const traits = traitsInput(options, (next) => {
    setOptions(next ?? []);
    props.onSave?.(next);
  });
  if (props.docked) {
    const instanceId = ProviderInstanceId.make("devin");
    const entries = deriveProviderInstanceEntries([
      {
        instanceId,
        driver: traits.provider,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models,
        slashCommands: [],
        skills: [],
      },
    ]);
    return (
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model="fusion"
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={new Map([[instanceId, models]])}
        triggerAriaLabel="Choose model"
        onInstanceModelChange={() => {}}
        effortColumn={<ComposerEffortColumn traits={traits} />}
      />
    );
  }
  return (
    <>
      <div data-model-picker-effort>
        <ComposerEffortColumn traits={traits} />
      </div>
      <p role="status">{describeComposerEffort(traits, "bars", "sm").suffix}</p>
    </>
  );
}

it("draws an agent's reasoning as bars and keeps its mode out of the levels", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  const status = screen.getByRole("status");
  expect(status.element().querySelector("[data-composer-effort-glyph]")).not.toBeNull();
  await expect.element(status).toHaveTextContent("");

  const levels = screen.getByRole("radiogroup", { name: "Thinking" });
  await expect.element(levels.getByRole("radio")).toHaveLength(3);
  await expect.element(screen.getByRole("radio", { name: "Plan" })).not.toBeInTheDocument();

  // Up and Down walk from the levels through the option rows without opening their menus.
  await userEvent.tab();
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  const speed = screen.getByRole("button", { name: "Speed: Standard" });
  await expect.element(speed).toHaveFocus();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("menuitemradio", { name: "Standard" })).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await expect.element(speed).toHaveFocus();

  await userEvent.click(screen.getByText("Auto-approve tools"));
  await expect
    .element(screen.getByRole("switch", { name: "Auto-approve tools" }))
    .toHaveAttribute("aria-checked", "true");

  await userEvent.click(screen.getByRole("button", { name: "Session Mode: Bypass Permissions" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Plan" }));
  await expect
    .element(screen.getByRole("button", { name: "Session Mode: Plan" }))
    .toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
});

it("focuses a reasoning level by its first letter without selecting it", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  await userEvent.tab();
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("l");
  await expect.element(screen.getByRole("radio", { name: "Low" })).toHaveFocus();
  await expect
    .element(screen.getByRole("radio", { name: "Medium" }))
    .toHaveAttribute("aria-checked", "true");
  for (const key of ["{Control>}h{/Control}", "{Meta>}h{/Meta}", "{Alt>}h{/Alt}", "{Delete}"]) {
    await userEvent.keyboard(key);
    await expect.element(screen.getByRole("radio", { name: "Low" })).toHaveFocus();
  }
  await userEvent.keyboard("H");
  await expect.element(screen.getByRole("radio", { name: "High" })).toHaveFocus();
  // Wraps past the last level back to the first match.
  await userEvent.keyboard("m");
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("h{Enter}");
  await expect
    .element(screen.getByRole("radio", { name: "High" }))
    .toHaveAttribute("aria-checked", "true");
});

function enableSlider(): Disposable {
  const previous = getUiExtensionEnabled("effort-slider");
  setUiExtensionEnabled("effort-slider", true);
  return { [Symbol.dispose]: () => setUiExtensionEnabled("effort-slider", previous) };
}

it("changes only catalog levels in a narrow model picker and retains the pick in the original menu", async () => {
  using _slider = enableSlider();
  const size = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(size.width, size.height) };
  await page.viewport(390, 844);
  const onSave = vi.fn();
  await using screen = await render(<Column docked onSave={onSave} />);
  await screen.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  const slider = page.getByRole("slider", { name: "Thinking" });
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Medium");
  await expect.element(slider).toHaveAttribute("max", "2");
  await expect.element(slider).toHaveFocus();
  const box = slider.element().getBoundingClientRect();
  expect(box.height).toBeGreaterThan(box.width);
  await userEvent.pointer([
    { target: slider, coords: { x: box.width / 2, y: box.height / 2 }, keys: "[MouseLeft>]" },
    { target: slider, coords: { x: box.width / 2, y: 3 } },
  ]);
  await expect.element(slider).toHaveAttribute("aria-valuetext", "High");
  expect(onSave).not.toHaveBeenCalled();
  await userEvent.pointer("[/MouseLeft]");
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(onSave.mock.calls[0]?.[0]).toContainEqual({ id: "thought_level", value: "high" });
  await userEvent.click(page.getByRole("button", { name: "Low", exact: true }));
  await expect.element(slider).toHaveFocus();
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Low");
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Medium");
  await userEvent.keyboard("{Home}{ArrowDown}");
  await expect
    .element(page.getByRole("button", { name: "Session Mode: Bypass Permissions" }))
    .toHaveFocus();
  await userEvent.keyboard("{ArrowUp}{End}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "High");
  await userEvent.tab();
  await expect
    .element(page.getByRole("button", { name: "Session Mode: Bypass Permissions" }))
    .toHaveFocus();
  await act(() => setUiExtensionEnabled("effort-slider", false));
  await expect.element(slider).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("radio", { name: "High" }))
    .toHaveAttribute("aria-checked", "true");
});

it("does not invent slider positions for a prompt-controlled or unsupported selection", async () => {
  using _slider = enableSlider();
  const traits = {
    ...traitsInput([], () => {}),
    models: [
      {
        slug: "fusion",
        name: "Agent",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              type: "select",
              role: "reasoning",
              id: "custom_level",
              label: "Intensity",
              currentValue: "ten",
              promptInjectedValues: ["ultrathink"],
              options: [
                { id: "ten", label: "Ten" },
                { id: "hundred", label: "Hundred" },
                { id: "ultrathink", label: "Ultrathink" },
              ],
            },
          ],
        }),
      },
    ],
  } satisfies TraitsSelectionInput;
  await using screen = await render(<ComposerEffortColumn traits={traits} />, { router: false }); // no routes involved
  const slider = screen.getByRole("slider", { name: "Intensity" });
  await expect.element(slider).toHaveAttribute("max", "1");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Ten");
  await screen.rerender(<ComposerEffortColumn traits={{ ...traits, promptUltrathink: "body" }} />);
  await expect.element(slider).not.toBeInTheDocument();
  await expect.element(screen.getByRole("radio", { name: "Hundred" })).toBeDisabled();
  await screen.rerender(
    <ComposerEffortColumn
      traits={{
        ...traits,
        reportedModelSelection: {
          instanceId: ProviderInstanceId.make("devin"),
          model: "fusion",
          options: [{ id: "custom_level", value: "not-in-catalog" }],
        },
      }}
    />,
  );
  await expect.element(slider).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("radio", { name: "Ten" }))
    .toHaveAttribute("aria-checked", "false");
});
