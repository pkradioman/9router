# mistral-vibe #1780 — client prompt rejected while a scheduled loop runs

Upstream issue candidate for [mistralai/mistral-vibe](https://github.com/mistralai/mistral-vibe)
(accepts issues, not community PRs). Found while building the 9router `vibe-cli` ACP
transport: one long-lived `vibe-acp` per gateway, and a client prompt that lands while a
cron/loop Turn is running fails with `A turn is already running`.

- Issue body: [ISSUE.md](ISSUE.md)
- Proposed fix (diff against 3.2.1, `0634fdb8`): [fix.patch](fix.patch)
- Upstream status as of 2026-12-09: **not filed yet** — deciding scope/attribution first.

## What the fix does

| File | Change |
|---|---|
| `vibe/app_server/session.py` | `_open_turn()` wraps the turn prologue: if a Turn this client did not start is running, wait (50 ms poll, `_wait_for_other_turn`) instead of raising; a start that loses the race retries on `turn_conflict`. `cancel_waiting_turn()` ends only the wait, never the running Turn. |
| `vibe/acp/session.py` | `admit_prompt()` FIFO lock keeps queued prompts in arrival order; `prompt_waiting` exposes the wait; `cancel_prompt()` cancels the wait first. |
| `vibe/acp/agent.py` | A prompt whose wait is cancelled answers `stop_reason: "cancelled"` (like a turn-level cancel) instead of leaking the error. |
| `tests/acp/test_session.py` | stub gains `cancel_waiting_turn`. |
| `tests/acp/test_prompt_waits_for_active_turn.py` (new) | 3 tests over the real ACP bridge + in-process app server with a gated provider stream. |

## Evidence (rerun-build, 2026-12-09)

- With patch: new tests 3/3 pass; full `tests/acp/` **389 passed**.
- Control (patch sources stashed, new test kept): **3/3 fail** —
  `AssertionError: the prompt was refused instead of waiting` /
  `'AcpSession' object has no attribute 'prompt_waiting'`, i.e. the reported symptom.

Repro on the VM: `~/mistral-vibe` (v3.2.1, `.venv`), patch applied to the working tree.
