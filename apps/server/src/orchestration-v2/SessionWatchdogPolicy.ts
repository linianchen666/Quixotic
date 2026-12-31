import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";

const WATCHDOG_BACKOFF_BASE_MS = 5_000;
const WATCHDOG_BACKOFF_MAX_MS = 5 * 60 * 1_000;

const NON_NETWORK_FAILURE_CLASSES: ReadonlySet<string> = new Set([
  "usage_limit",
  "permission_error",
  "validation_error",
]);

const NON_NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "QUOTA_EXHAUSTED",
  "RESOURCE_EXHAUSTED",
  "RATE_LIMIT_EXCEEDED",
  "RATE_LIMIT_ERROR",
  "TOO_MANY_REQUESTS",
  "USAGE_LIMIT",
  "INSUFFICIENT_QUOTA",
  "BILLING_HARD_LIMIT_REACHED",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "VALIDATION_REQUIRED",
  "AUTH_REQUIRED",
  "INVALID_API_KEY",
  "ABORT_ERR",
  "ERR_CANCELED",
  "CANCELLED",
  "CANCELED",
  "USER_ABORTED",
  "INTERRUPTED",
  "TURN_INTERRUPTED",
  "INVALID_ARGUMENT",
  "INVALID_THINKING_SIGNATURE",
  "ENOENT",
  "EPERM",
  "400",
  "401",
  "403",
  "404",
  "413",
  "422",
  "429",
]);

const NON_NETWORK_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  // Mixed gateway messages must defer to a nested quota or permission failure.
  /\b(?:quota|resource[_ -]?exhausted|usage[_ -]?limit[_ -]?exceeded|429)\b|额度|配额|限流|用量上限|用户(?:取消|中断|停止)|权限不足/iu,
  /\b(?:rate[_\s-]?limit(?:ed|ing|_error|_exceeded)?|too many requests|quota[_\s-]?(?:exceeded|exhausted)|usage[_\s-]?limit|insufficient[_\s-]?quota|credit balance|billing(?:[_\s-]+hard)?[_\s-]?limit)\b/iu,
  // Auth / permission / account verification
  /\b(?:unauthenticated|unauthorized|authentication\s+failed|invalid[_\s-]?api[_\s-]?key|sign[\s-]?in(?:\s+again|\s+required)?|log[\s-]?in\s+required|verify your google account|permission[_\s-]?denied|access[_\s-]?denied|forbidden|token\s+expired|session\s+expired|operation not permitted|EPERM)\b/iu,
  /(?:\b(?:http|status|error)\s*:?\s*(?:401|403)\b|\(code\s+(?:401|403)\)|\[(?:401|403)\])/iu,
  // User interrupt / cancellation / abort
  /\b(?:(?:aborted|interrupted|cancell?ed|stopped)\s+by\s+(?:the\s+)?user|user\s+(?:aborted|interrupted|cancell?ed|stopped)|(?:turn|run)\s+(?:was\s+)?(?:interrupted|cancell?ed|aborted)|(?:request|operation)\s+was\s+(?:aborted|cancell?ed)|AbortError)\b/iu,
  // Validation / local process / non-network failures
  /\b(?:request is too large|payload too large|request entity too large|context length exceeded|provider process exited|SQLITE_[A-Z_]+)\b/iu,
  /(?:\b(?:http|status|error)\s*:?\s*(?:400|413|422)\b|\(code\s+(?:400|413|422)\))/iu,
];

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  // POSIX / Node socket & DNS codes
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NODATA",
  "EAI_NONAME",
  "ENETUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "EPIPE",
  "ESOCKETTIMEDOUT",
  // Node / Chromium / Electron network codes
  "ERR_SOCKET_CLOSED",
  "ERR_SOCKET_TIMEOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_NETWORK",
  "ERR_INTERNET_DISCONNECTED",
  "ERR_NAME_NOT_RESOLVED",
  "ERR_CONNECTION_RESET",
  "ERR_CONNECTION_REFUSED",
  "ERR_CONNECTION_CLOSED",
  "ERR_CONNECTION_ABORTED",
  "ERR_CONNECTION_TIMED_OUT",
  "ERR_TIMED_OUT",
  "ERR_PROXY_CONNECTION_FAILED",
  // Undici / fetch codes
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
  // gRPC / HTTP gateway / adapter timeout codes
  "DEADLINE_EXCEEDED",
  "UNAVAILABLE",
  "NETWORK_ERROR",
  "CONNECTION_ERROR",
  "CONNECTION_RESET",
  "CONNECTION_TIMEOUT",
  "REQUEST_TIMEOUT",
  "GATEWAY_TIMEOUT",
  "BAD_GATEWAY",
  "SERVICE_UNAVAILABLE",
  "STREAM_DISCONNECTED",
  "CLAUDE_REQUEST_UNANSWERED",
]);

const NETWORK_HTTP_STATUS_CODE = /^(?:408|502|503|504)(?:\b|$)/u;

const NETWORK_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  /网络(?:问题|错误|异常|故障|连接中断|超时)|连接(?:超时|被重置)/u,
  /\bnetwork\s+(?:issue|error|failure|timeout|unreachable|is\s+unreachable|is\s+offline)\b/iu,
  /\bcheck\s+(?:your|the|this\s+machine'?s)\s+(?:network|internet)\s+connection\b/iu,
  /\b(?:could\s+not|unable\s+to|failed\s+to|cannot)\s+(?:reach|connect\s+to)\b/iu,
  /\b(?:no\s+internet(?:\s+connection)?|appears\s+to\s+be\s+offline|you\s+are\s+offline)\b/iu,
  // Connection & socket disconnects
  /\b(?:connection|socket)\s+(?:reset|refused|closed|lost|dropped|aborted|terminated|timed\s*out|timeout)\b/iu,
  /\b(?:socket\s+hang\s+up|other\s+side\s+closed|premature\s+close|broken\s+pipe|unexpected\s+eof|tls\s+connection\s+was\s+established)\b/iu,
  /\b(?:client|stream)\s+disconnected\b/iu,
  // Fetch / DNS / Go net-http / gateway timeouts
  /\b(?:fetch\s+failed|failed\s+to\s+fetch)\b/iu,
  /\b(?:getaddrinfo|dns\s+lookup\s+failed|could\s+not\s+resolve\s+host|no\s+such\s+host|name\s+resolution)\b/iu,
  /\b(?:dial\s+tcp|read\s+tcp|write\s+tcp|i\/o\s+timeout|context\s+deadline\s+exceeded|deadline\s+exceeded)\b/iu,
  /\b(?:request|response|read|connect|connection|gateway)\s+timed?\s*-?\s*out\b/iu,
  /\b(?:upstream\s+connect\s+error|bad\s+gateway|service\s+unavailable|gateway\s+time-?out|gateway in front of it is not responding)\b/iu,
  /\b(?:host\s+is\s+unreachable|no\s+route\s+to\s+host)\b/iu,
  // Explicit transient HTTP gateway status codes in error text
  /(?:\b(?:http|status|error)\s*:?\s*(?:408|502|503|504)\b|\(code\s+(?:408|502|503|504)\)|\b(?:408\s+request\s+timeout|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+time-?out)\b)/iu,
];

export function isWatchdogNetworkFailure(
  thread: Pick<OrchestrationV2ThreadShell, "lastError" | "lastErrorClass" | "lastErrorCode">,
): boolean {
  if (thread.lastErrorClass != null && NON_NETWORK_FAILURE_CLASSES.has(thread.lastErrorClass)) {
    return false;
  }

  const code = thread.lastErrorCode?.trim().toUpperCase() ?? "";
  const message = thread.lastError ?? "";
  if (
    NON_NETWORK_ERROR_CODES.has(code) ||
    NON_NETWORK_TEXT_PATTERNS.some((pattern) => pattern.test(message) || pattern.test(code))
  )
    return false;
  return (
    NETWORK_ERROR_CODES.has(code) ||
    NETWORK_HTTP_STATUS_CODE.test(code) ||
    NETWORK_TEXT_PATTERNS.some((pattern) => pattern.test(message)) ||
    (message.match(/\b[A-Z][A-Z0-9_]{3,}\b/gu) ?? []).some(
      (token) => token !== "UNAVAILABLE" && NETWORK_ERROR_CODES.has(token),
    )
  );
}

export function watchdogBackoffMs(attempt: number): number {
  const exponent = Math.max(0, Math.floor(attempt || 0));
  return Math.min(WATCHDOG_BACKOFF_MAX_MS, WATCHDOG_BACKOFF_BASE_MS * 2 ** exponent);
}
