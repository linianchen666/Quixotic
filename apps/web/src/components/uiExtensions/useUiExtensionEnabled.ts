import { useSyncExternalStore } from "react";

export type UiExtensionId = "edge-glow" | "effort-slider" | "desk-pet";

function createPreference(id: UiExtensionId) {
  const key = `quixotic:ui-extension:v1:${id}`;
  const listeners = new Set<() => void>();
  let temporaryValue: boolean | undefined;

  function read() {
    if (temporaryValue !== undefined) return temporaryValue;
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem(key) === "true";
    } catch {
      return false;
    }
  }

  function notify() {
    for (const listener of listeners) listener();
  }

  function onStorage(event: StorageEvent) {
    if (event.key !== null && event.key !== key) return;
    try {
      if (event.storageArea !== window.localStorage) return;
    } catch {
      return;
    }
    temporaryValue = undefined;
    notify();
  }

  return {
    read,
    set(enabled: boolean) {
      if (typeof window === "undefined") return;
      try {
        if (enabled) window.localStorage.setItem(key, "true");
        else window.localStorage.removeItem(key);
        temporaryValue = undefined;
      } catch {
        // Private browsing and storage quotas must not break controls in the current tab.
        temporaryValue = enabled;
      }
      notify();
    },
    subscribe(listener: () => void) {
      if (listeners.size === 0) window.addEventListener("storage", onStorage);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) window.removeEventListener("storage", onStorage);
      };
    },
  };
}

const preferences = {
  "edge-glow": createPreference("edge-glow"),
  "effort-slider": createPreference("effort-slider"),
  "desk-pet": createPreference("desk-pet"),
} satisfies Record<UiExtensionId, ReturnType<typeof createPreference>>;

const off = () => false;

export function getUiExtensionEnabled(id: UiExtensionId): boolean {
  return preferences[id].read();
}

export function setUiExtensionEnabled(id: UiExtensionId, enabled: boolean): void {
  preferences[id].set(enabled);
}

export function useUiExtensionEnabled(id: UiExtensionId): boolean {
  const preference = preferences[id];
  return useSyncExternalStore(preference.subscribe, preference.read, off);
}
