import { afterEach, expect, it, vi } from "vite-plus/test";

import { getUiExtensionEnabled, setUiExtensionEnabled } from "./useUiExtensionEnabled";

afterEach(() => vi.unstubAllGlobals());

it("keeps switches usable when reading or writing storage is blocked", () => {
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  let blocked = true;
  vi.stubGlobal("window", {
    get localStorage() {
      if (blocked) throw new Error("Storage denied");
      return localStorage;
    },
  });

  expect(getUiExtensionEnabled("desk-pet")).toBe(false);
  setUiExtensionEnabled("desk-pet", true);
  expect(getUiExtensionEnabled("desk-pet")).toBe(true);
  expect(getUiExtensionEnabled("edge-glow")).toBe(false);

  blocked = false;
  setUiExtensionEnabled("desk-pet", true);
  expect([...values.values()]).toEqual(["true"]);
  using quota = vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
    throw new Error("Write denied");
  });
  setUiExtensionEnabled("desk-pet", false);
  expect(getUiExtensionEnabled("desk-pet")).toBe(false);
  quota.mockRestore();

  setUiExtensionEnabled("desk-pet", false);
  expect(values.size).toBe(0);
});
