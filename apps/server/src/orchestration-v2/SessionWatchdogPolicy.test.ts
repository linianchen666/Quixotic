import { assert, describe, it } from "@effect/vitest";

import { isWatchdogNetworkFailure, watchdogBackoffMs } from "./SessionWatchdogPolicy.ts";

describe("watchdogBackoffMs", () => {
  it("uses 5s, 10s, 20s exponential backoff from attempt 0 and caps at 5 minutes without a retry limit", () => {
    assert.equal(watchdogBackoffMs(0), 5_000);
    assert.equal(watchdogBackoffMs(1), 10_000);
    assert.equal(watchdogBackoffMs(2), 20_000);
    assert.equal(watchdogBackoffMs(3), 40_000);
    assert.equal(watchdogBackoffMs(4), 80_000);
    assert.equal(watchdogBackoffMs(5), 160_000);
    assert.equal(watchdogBackoffMs(6), 300_000);
    assert.equal(watchdogBackoffMs(7), 300_000);
    assert.equal(watchdogBackoffMs(100), 300_000);
    assert.equal(watchdogBackoffMs(10_000), 300_000);
  });

  it("handles negative, fractional, and non-finite attempts safely", () => {
    assert.equal(watchdogBackoffMs(-1), 5_000);
    assert.equal(watchdogBackoffMs(-Infinity), 5_000);
    assert.equal(watchdogBackoffMs(Number.NaN), 5_000);
    assert.equal(watchdogBackoffMs(1.9), 10_000);
    assert.equal(watchdogBackoffMs(Infinity), 300_000);
  });
});

describe("isWatchdogNetworkFailure", () => {
  it("recognizes Antigravity network issue wording and Go/gRPC transport failures", () => {
    assert.isTrue(
      isWatchdogNetworkFailure({
        lastErrorClass: "provider_error",
        lastError: "Agent terminated due to a network issue. Please check your connection.",
        lastErrorCode: null,
      }),
    );
    assert.isTrue(
      isWatchdogNetworkFailure({
        lastErrorClass: "provider_error",
        lastError:
          "Antigravity has not reached Google after 30 seconds. Check this machine's network connection.",
        lastErrorCode: null,
      }),
    );
    assert.isTrue(
      isWatchdogNetworkFailure({
        lastErrorClass: "provider_error",
        lastError:
          'Post "https://cloudcode-pa.googleapis.com/v1": dial tcp 142.250.0.1:443: i/o timeout',
        lastErrorCode: null,
      }),
    );
    assert.isTrue(
      isWatchdogNetworkFailure({
        lastErrorClass: "provider_error",
        lastError: "upstream connect error or disconnect/reset before headers",
        lastErrorCode: "UNAVAILABLE",
      }),
    );
    assert.isTrue(
      isWatchdogNetworkFailure({
        lastErrorClass: "provider_error",
        lastError: "Bad Gateway",
        lastErrorCode: "502 Bad Gateway",
      }),
    );
    assert.isTrue(
      isWatchdogNetworkFailure({
        lastErrorClass: "transport_error",
        lastError: "context deadline exceeded",
        lastErrorCode: "DEADLINE_EXCEEDED",
      }),
    );
  });

  it("recognizes common disconnect, DNS, and timeout codes and messages", () => {
    for (const code of [
      "ECONNRESET",
      "ECONNREFUSED",
      "ECONNABORTED",
      "ETIMEDOUT",
      "ENOTFOUND",
      "EAI_AGAIN",
      "ENETUNREACH",
      "EHOSTUNREACH",
      "EPIPE",
      "ESOCKETTIMEDOUT",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
      "UND_ERR_SOCKET",
      "ERR_INTERNET_DISCONNECTED",
      "claude_request_unanswered",
      "503",
      "504",
    ]) {
      assert.isTrue(
        isWatchdogNetworkFailure({
          lastErrorClass: "transport_error",
          lastError: null,
          lastErrorCode: code,
        }),
        `expected code ${code} to match`,
      );
    }

    for (const message of [
      "网络连接中断",
      "TypeError: fetch failed",
      "socket hang up",
      "read ECONNRESET",
      "getaddrinfo ENOTFOUND api.openai.com",
      "Client network socket disconnected before secure TLS connection was established",
      "Stream disconnected before completion",
      "Connection reset by peer",
      "Request timed out after 30000ms",
      "Claude sent nothing for 10 minutes. The API or a gateway in front of it is not responding.",
    ]) {
      assert.isTrue(
        isWatchdogNetworkFailure({
          lastErrorClass: "unknown",
          lastError: message,
          lastErrorCode: null,
        }),
        `expected message "${message}" to match`,
      );
    }
  });

  it("does not retry ambiguous hangs or nested limits reported as a gateway failure", () => {
    for (const [lastErrorCode, lastError] of [
      [null, "Local process is not responding"],
      ["503", "RESOURCE_EXHAUSTED: connection reset"],
      ["usageLimitExceeded", "Network issue"],
      ["503", "429 upstream network error"],
      ["ECONNRESET", "网络异常，已达到用量上限"],
      ["503", "Antigravity quota for this period reached"],
    ] as const) {
      assert.isFalse(
        isWatchdogNetworkFailure({ lastErrorClass: "provider_error", lastErrorCode, lastError }),
        lastError,
      );
    }
  });

  it("rejects non-network transport errors and empty errors", () => {
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "transport_error",
        lastError: null,
        lastErrorCode: null,
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "transport_error",
        lastError: "Provider turn failed.",
        lastErrorCode: null,
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "transport_error",
        lastError:
          "The provider process exited with code 1. Check the server logs for the provider's output, then retry the turn.",
        lastErrorCode: null,
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "transport_error",
        lastError:
          "The provider event stream closed unexpectedly. Retry the turn; if it keeps failing, check the provider and server logs.",
        lastErrorCode: null,
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "transport_error",
        lastError: "Failed to deliver runtime request response.",
        lastErrorCode: null,
      }),
    );
  });

  it("rejects usage limits, rate limits, auth/permission errors, validation errors, and user interrupts", () => {
    // Usage limit / rate limit
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "usage_limit",
        lastError: "You have reached your Antigravity quota for this period.",
        lastErrorCode: "QUOTA_EXHAUSTED",
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "provider_error",
        lastError:
          'API Error: 503 [upstream] [429]: {"type":"error","error":{"type":"rate_limit_error"}}',
        lastErrorCode: "503",
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "provider_error",
        lastError: "Rate limit exceeded while connecting to API",
        lastErrorCode: "RESOURCE_EXHAUSTED",
      }),
    );

    // Auth / permission
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "permission_error",
        lastError: "Verify your Google account, then retry this turn.",
        lastErrorCode: "VALIDATION_REQUIRED",
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "provider_error",
        lastError: "Your ChatGPT connection expired or was disconnected. Sign in again.",
        lastErrorCode: null,
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "transport_error",
        lastError: "401 Unauthorized: connection rejected",
        lastErrorCode: "UNAUTHENTICATED",
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "unknown",
        lastError: "The provider needs you to sign in.",
        lastErrorCode: "-32000",
      }),
    );

    // User interrupt / abort
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "unknown",
        lastError: "Turn interrupted by user",
        lastErrorCode: "INTERRUPTED",
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "transport_error",
        lastError: "Request was aborted",
        lastErrorCode: "ABORT_ERR",
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "transport_error",
        lastError: "Operation cancelled by user during network timeout",
        lastErrorCode: "CANCELLED",
      }),
    );

    // Validation / non-network provider errors
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "validation_error",
        lastError: "Connection timeout must be positive",
        lastErrorCode: "INVALID_ARGUMENT",
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "provider_error",
        lastError: "This thread's request is too large for the provider (HTTP 413).",
        lastErrorCode: "413",
      }),
    );
    assert.isFalse(
      isWatchdogNetworkFailure({
        lastErrorClass: "provider_error",
        lastError: "Antigravity stopped this turn because of an error.",
        lastErrorCode: null,
      }),
    );
  });
});
