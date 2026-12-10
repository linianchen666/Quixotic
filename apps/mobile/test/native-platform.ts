import { vi } from "vite-plus/test";

// Node/jsdom tests have no Expo manifest. Keep the constants boundary
// offline rather than loading Expo's native runtime or React Native's Flow.
vi.mock("expo-constants", () => ({ default: { expoConfig: null } }));
