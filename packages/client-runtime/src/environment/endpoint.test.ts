import { describe, expect, it } from "vite-plus/test";

import { deriveWsBaseUrl, normalizeHttpBaseUrl } from "./endpoint.ts";

describe("advertised endpoint helpers", () => {
  it("preserves proxy paths while normalizing HTTP and WebSocket base URLs", () => {
    expect(normalizeHttpBaseUrl("https://example.com/path?x=1#hash")).toBe(
      "https://example.com/path/",
    );
    expect(normalizeHttpBaseUrl("wss://example.com/socket")).toBe("https://example.com/socket/");
    expect(deriveWsBaseUrl("https://example.com/api")).toBe("wss://example.com/api/");
    expect(deriveWsBaseUrl("http://127.0.0.1:3773")).toBe("ws://127.0.0.1:3773/");
  });
});
