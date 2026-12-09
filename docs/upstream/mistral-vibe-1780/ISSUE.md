### Component

ACP

### Summary

When a session has scheduled loops (`cron`), each loop fire starts its own turn. A `session/prompt` from the ACP client during that turn fails right away with `A turn is already running`, and the user's message is lost. The client can't see the loop turn, so it has no way to wait for it.

It is much worse than an occasional collision, because loops fire exactly when the client acts:

- **A loop that came due while the session was idle fires when the next client prompt arrives, and it wins.** In the log below, the loop's turn starts within one second before the client's prompt reaches Vibe, and the prompt is rejected. Every time the user returns to the session, the first message fails.
- **A due loop also starts the moment a client turn ends,** including a turn that ended in a provider error, so the user's retry is rejected too.
- While the model is slow (stream stalls, 5xx retries), loop turns run for many minutes. With two loops on one session (30 min and 60 min), messages kept failing across hours of use.

Under ACP's [prompt-turn lifecycle](https://agentclientprotocol.com/protocol/v1/prompt-turn#4-check-for-completion), the response to `session/prompt` completes the turn, and the client may send the next prompt. ACP has no agent-initiated turns, so a spec-following client cannot avoid this.

### Reproduction steps

1. Start a session through `vibe-acp` from an ACP client (seen with T3 Code's ACP Registry).
2. Have the agent create a scheduled loop with the `cron` tool (seen with 30-minute and 60-minute intervals).
3. Leave the session idle past the loop's next due time.
4. Send a `session/prompt`.

**Expected:** the prompt is accepted. Vibe already queues turns internally (`turn_waits`, `_turn_queue`), so a client prompt could wait behind the loop turn, or an overdue loop could wait behind a client prompt.

**Actual:** the loop fires first, and the prompt fails within about 60 ms with `A turn is already running` (`HarnessTurnConflictError` from `_reject_active_turn` in `vibe/_session.py`). The same prompt succeeds on the same session once the loop turn ends, with no other client action.

### Versions / environment

mistral-vibe 3.2.1 (`vibe-acp` binary, bundled Python 3.12), macOS 27.3 arm64, client T3 Code 0.1.14 nightly (ACP Registry, one long-lived `vibe-acp` process).

### Logs & screenshots

```shell
# Session A: two cron loops. Loop fire times come from the session journal
# (turn/start with userDisplayContent type "vibe.scheduled_loop", firedAt);
# client prompt results come from the client's ACP log.
loop fired 18:02:46  ->  client prompt failed 18:02:51  "A turn is already running"
loop fired 18:51:29  ->  client prompt failed 18:51:34
(client switched away for ~6 h, then sent a prompt)
loop fired 01:16:42  ->  client prompt started 01:16:42.967, failed 01:16:43
loop fired 01:27:34  ->  client prompt failed 01:28:29
loop fired 01:57:34  ->  client prompt failed 01:58:11

# Session B: client turn ends in a provider error, a due loop starts immediately,
# and the user's retries are rejected until the loop turn ends.
02:34:11  client prompt fails: API error, Status 520  |  loop fired 02:34:11
02:36:33, 02:40:19, 02:43:23  client prompts fail: "A turn is already running"
02:44:06  client prompt succeeds (same session)

# Session C: one 30-minute loop.
04:52:10.865Z  client prompt succeeded
04:52:40       loop fired
04:53:03.053Z  client prompt failed: "A turn is already running"
04:54:52.400Z  client prompt succeeded (same session, nothing else sent)
```

Related but different: #1493 and #1629 cover a turn left stuck forever after a crash. Here the blocking turns are healthy loop turns, and each session recovers once the loop turn ends.

Context: a client-side retry for this error was proposed to T3 Code and declined, because its ACP support follows the spec strictly and leaves agent-specific behavior to the agent (pingdotgg/t3code#49214). That PR guessed Vibe answered `end_turn` before releasing the turn. The session journals show the real cause is scheduled loops.

