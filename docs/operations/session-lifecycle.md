# Listen for session changes

Use an environment session with `orchestration:read`. A guest link or an MCP client token
cannot subscribe. Set `BASE` to the environment's HTTP origin and `TOKEN` to a bearer session
token. Use HTTPS for remote connections.

## Server-sent events

```sh
curl --no-buffer --fail-with-body \
  -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/orchestration/events"
```

The first `ready` event reports the current sequence. Without a cursor, the subscription
starts there and sets the SSE id so automatic reconnects can recover changes even before
the first lifecycle event arrives. Add `threadId` to the query to follow one thread. The feed excludes subagent
children by default. A `lifecycle` frame carries an SSE id and a JSON object containing
`sequence` and `event`. Read `event.status` for the transition, such as `waiting-input`,
`waiting-approval`, `completed` or `failed`. The feed includes the thread title and identifiers.
It omits messages, tool output and answers.

Save each lifecycle id after handling it. To reconnect, send `Last-Event-ID` or set
`afterSequence` to the saved id. The header takes precedence. On a resumed connection,
the ready watermark can be ahead of replay. Keep the saved id until replay is processed.
Sequence numbers can skip because other events share the same log. Store cursors separately
per environment and filter. HTTP 410 means old events were pruned. HTTP 409 means the cursor
is ahead of this environment. In either case refresh current thread state before restarting
without a cursor.

## WebSocket

Connect to `/ws?orchestrationProtocol=2` using an authenticated upgrade. Browser clients can
POST to `/api/auth/websocket-ticket/rpc` and append the returned short-lived `ticket` as
`wsTicket`. Keep session credentials out of URLs. Use one framing format per socket.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "orchestration.subscribeLifecycleEvents",
  "params": {
    "statuses": ["failed", "waiting-input", "waiting-approval"],
    "includeSubagentChildren": true
  }
}
```

Read the array in each response with `chunk: true` from `result`. The feed also supports
`afterSequence`, `projectId` and `threadId`. Ignore heartbeat frames. For the underlying
thread events, the native RPC equivalent on a separate socket is

```json
{
  "_tag": "Request",
  "id": "1",
  "tag": "orchestration.subscribeThread",
  "payload": { "threadId": "YOUR_THREAD_ID", "eventsOnly": true },
  "headers": []
}
```

Read `values` from each `Chunk`. The initial `synchronized` frame gives the starting cursor,
followed by any requested replay and live events. Lifecycle and events-only subscriptions
work without client ACKs. Ordinary thread subscriptions still use client ACKs unless you
explicitly set `autoAck` to true.

## Signed webhook

Delivery is off by default. A directly paired administrator with `access:write`,
`settings:write`, `providers:manage` and `orchestration:read` can GET or PATCH
`/api/orchestration/lifecycle-webhook`. Use a trusted receiver. HTTPS is required except
on loopback and private IPv4 networks. The signing secret is write-only. Set `HOOK_URL`
and `HOOK_SECRET` in your environment before running this example.

```sh
jq -n '{enabled:true, url:env.HOOK_URL, secret:env.HOOK_SECRET, statuses:["failed"]}' |
  curl --fail-with-body -X PATCH -H "Authorization: Bearer $TOKEN" \
    -H 'Content-Type: application/json' --data-binary @- \
    "$BASE/api/orchestration/lifecycle-webhook"
```

Optional `projectIds` and `statuses` lists restrict delivery. Empty lists match all.
Use `includeSubagentChildren` to include child agents. The POST body contains
`type` set to `orchestration.lifecycle` and the `event`. Verify `X-Quixotic-Signature`
as `sha256=` followed by the lowercase hexadecimal HMAC-SHA256 of the exact body bytes
using the UTF-8 secret. Compare in constant time. Deduplicate using `Idempotency-Key`
(environment id and sequence) and return a 2xx response within ten seconds.
Failures retry with exponential backoff up to twelve attempts. Retries can arrive
out of order. Disabling delivery or changing the destination drops pending deliveries.
PATCH `{"enabled":false,"secret":null,"url":""}` to disable and clear credentials.
