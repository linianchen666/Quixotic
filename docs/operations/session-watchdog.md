# Resume a conversation after a network failure

Automatic recovery is off by default. Use a directly paired environment session with
`orchestration:read`, `orchestration:operate` and `settings:write`. Set `BASE` to the server
origin, `THREAD` to the URL-encoded thread ID and `TOKEN` to your bearer token.

```sh
url="$BASE/api/orchestration/threads/$THREAD/watchdog"
curl --fail-with-body -H "Authorization: Bearer $TOKEN" "$url"
curl --fail-with-body -X PATCH -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data '{"enabled":true}' "$url"
```

Send `{"enabled":false}` to cancel pending recovery. This does not interrupt a turn that
already started. The switch survives server restarts. It applies to the latest failed run
even when enabled after the failure. Use GET to check the switch, zero-based backoff
attempt and next scheduled time in Unix milliseconds. A null deadline means no attempt is
currently scheduled. The scheduler checks due work every five seconds.

The server waits at least five seconds before sending a continuation in the same thread.
Consecutive network failures double the wait up to five minutes. There is no attempt
limit. Each new turn may consume provider quota and retains the thread's existing permissions.
A new manual turn starts a new retry chain. Stop, a pending approval or question, archived
or explicitly settled conversations, queued messages and active runs prevent automatic continuation.
Workflow and subagent threads are excluded.

For a usage limit, a reset time later than the failure is required. A snooze can delay
recovery further. A scheduled resume or explicit cancellation takes precedence. When the server
only snoozes the conversation, the watchdog can resume it at the reset time.
Without a valid reset time, check the provider and resume manually once capacity returns.
Permission failures, invalid requests and unclassified provider failures do not trigger sends.

Before dispatch the server saves the current Git worktree contents, including staged,
unstaged and non-ignored untracked files, using a private ref per thread in each checkout.
A capture failure delays dispatch. No commit is added to your branch, no files are reset
and no changes are pushed. Non-Git folders have no Git snapshot. The latest snapshot
replaces the preceding one. Inspect local snapshots with

```sh
git for-each-ref --format='%(refname) %(objectname)' refs/t3/watchdog/
```

The suffix is the first 32 hexadecimal characters of the SHA-256 of the original thread
ID. Use `git diff <ref>` to review changes before restoring any files.
