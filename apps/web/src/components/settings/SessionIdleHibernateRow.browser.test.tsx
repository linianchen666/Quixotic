import { RegistryProvider } from "@effect/atom-react";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SessionIdleHibernateRow } from "./SessionIdleHibernateRow";
import "~/index.css";

const state = vi.hoisted(() => ({ update: vi.fn(), supported: true }));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => DEFAULT_UNIFIED_SETTINGS) as never,
  useScopedSettingsMixed: () => false,
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
  useUpdateScopedSettings: () => state.update,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    connectedEnvironments: [
      { serverConfig: { environment: { capabilities: { threadHibernate: state.supported } } } },
    ],
  })) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: () => true,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

it("sets and disables the idle timeout on a narrow screen and hides it on legacy hosts", async () => {
  const panel = () => (
    <RegistryProvider>
      <SessionIdleHibernateRow />
    </RegistryProvider>
  );
  await page.viewport(390, 844);
  await using screen = await render(panel());
  const control = screen.getByRole("combobox", { name: "Hibernate idle sessions" });
  await expect.element(control).toHaveTextContent("Default (2–30 min)");
  expect(screen.container.scrollWidth).toBeLessThanOrEqual(390);
  await control.click();
  await page.getByRole("option", { name: "5 minutes", exact: true }).click();
  expect(state.update).toHaveBeenLastCalledWith({ sessionIdleHibernateMinutes: 5 });
  await control.click();
  await page.getByRole("option", { name: "Never", exact: true }).click();
  expect(state.update).toHaveBeenLastCalledWith({ sessionIdleHibernateMinutes: 0 });
  state.supported = false;
  await screen.rerender(panel());
  await expect.element(control).not.toBeInTheDocument();
});
