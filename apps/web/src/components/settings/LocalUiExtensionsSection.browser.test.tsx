import { RegistryProvider } from "@effect/atom-react";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { act, render } from "../../../test/render";
import { PluginsSettingsPanel } from "./PluginsSettingsPanel";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import {
  getUiExtensionEnabled,
  setUiExtensionEnabled,
} from "../uiExtensions/useUiExtensionEnabled";

it("changes only local preferences with no plugin host and observes another tab clearing them", async () => {
  setUiExtensionEnabled("desk-pet", false);
  await using screen = await render(
    <RegistryProvider>
      <SettingsScopeProvider search={{}} onChange={() => {}} singleEnvironment>
        <PluginsSettingsPanel />
      </SettingsScopeProvider>
    </RegistryProvider>,
    { router: "/settings/plugins" },
  );
  const pet = screen.getByRole("switch", { name: "Desk pet" });
  await expect.element(pet).not.toBeChecked();
  await pet.click();
  await expect.element(pet).toBeChecked();
  expect(getUiExtensionEnabled("desk-pet")).toBe(true);
  await expect.element(screen.getByRole("switch", { name: "Chat edge glow" })).not.toBeChecked();

  const key = "quixotic:ui-extension:v1:desk-pet";
  expect(localStorage.getItem(key)).toBe("true");
  await act(() => {
    localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent("storage", { key: null, storageArea: localStorage }));
  });
  await expect.element(pet).not.toBeChecked();
});
