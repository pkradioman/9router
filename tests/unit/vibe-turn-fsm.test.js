import crypto from "node:crypto";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { conversationKey, setAcpClientForTests } from "open-sse/executors/vibe-cli.js";
import {
  body,
  bypassed,
  capture,
  dialed,
  FakeAcp,
  foreignNoDial,
  mcpCall,
  mcpInit,
  run,
  TOOL,
} from "./helpers/vibe-turn-harness.js";

// Transition-coverage test for the turn controller. SPEC below is the declared
// state machine (states/guards taken from the executor's decision points). Each
// scenario must present evidence for the transitions it claims, and the file
// fails if any declared transition was never exercised — that is the coverage
// measurement: missing transition = red suite, not a judgement call.
//
//   SELECT  ──fresh──────────────────────────────► PROMPT
//           ├──continuation(prefix, idle)─────────► PROMPT
//           ├──keep stored session (short view)───► PROMPT (new, not remembered)
//           └──replace stored (non-prefix, longer)► PROMPT
//   PROMPT  ──capture─────────────────────────────► RELAY
//           ├──no capture, no failure─────────────► DELIVER (gate flush)
//           ├──stop sequence hit──────────────────► DELIVER (trimmed)
//           ├──lost (no init + attempted)─────────► RETRY_LOST ──► PROMPT
//           ├──bypass (init + attempted, no call)─► RETRY_BYPASS ──► PROMPT
//           ├──retry #2 also failed───────────────► CHILD_RESTART ──► PROMPT
//           ├──retry #3 also failed───────────────► GIVEUP_*
//           ├──prompt rejected on fresh session───► ERROR
//           └──prompt rejected on continuation────► REBUILD_ONCE ──► PROMPT
//   ANY     ──abort───────────────────────────────► ABORT
const SPEC = {
  SELECT_FRESH: (r) => r.trace.some((l) => l.includes("mcp url bound (fresh session")),
  SELECT_CONTINUATION: (r) => r.trace.some((l) => l.includes("mcp continuation rebind")),
  SELECT_KEEP_STORED: (r) => r.fake.dropped.length === 1 && r.fake.forgotten.length === 0,
  SELECT_REPLACE: (r) => r.fake.forgotten.length === 1 && r.fake.prompts.length === 1,
  RELAY_CALLS: (r) => r.out.toolCalls.length > 0 && r.out.finishes.at(-1) === "tool_calls",
  RELAY_FIRST_ONLY: (r) => r.trace.some((l) => l.includes("parallel_tool_calls:false")),
  DELIVER_TEXT: (r) => r.out.contents.length > 0 && r.out.finishes.at(-1) === "stop",
  STOP_TRIM: (r) =>
    r.out.contents.length > 0 &&
    !r.out.contents.join("").includes("STOP") &&
    r.out.finishes.at(-1) === "stop",
  TOOLCHOICE_NONE_DELIVER: (r) => r.out.contents.length > 0 && r.fake.prompts.length === 1 && r.out.errors.length === 0,
  RETRY_LOST: (r) => r.trace.some((l) => /connector missing .*attempt=1/.test(l)),
  RETRY_BYPASS: (r) => r.trace.some((l) => /builtin bypass .*attempt=1/.test(l) && !l.includes("(continuation)")),
  RETRY_BYPASS_CONT: (r) => r.trace.some((l) => /builtin bypass .*\(continuation\)/.test(l)),
  CHILD_RESTART: (r) => r.trace.some((l) => l.includes("restarting vibe-acp to recover the MCP connector")),
  GIVEUP_BYPASS: (r) => r.out.errors.some((e) => e.includes("built-in tools the gateway denies")),
  GIVEUP_LOST: (r) => r.out.errors.some((e) => e.includes("did not register the MCP connector")),
  ERROR_FRESH: (r) => r.out.errors.length === 1 && r.out.errors[0].startsWith("vibe: "),
  REBUILD_ONCE: (r) => r.trace.some((l) => l.includes("continuation failed (boom); rebuilding a fresh session")),
  ABORT: (r) => r.out.errors.includes("Request aborted"),
};

const covered = new Set();
function expectTransitions(r, ids) {
  for (const id of ids) {
    expect(SPEC[id], `unknown transition ${id}`).toBeDefined();
    expect(SPEC[id](r), `transition ${id}`).toBe(true);
    covered.add(id);
  }
}

const ONE_ASK = [{ role: "user", content: "write notes.txt, then reply DONE" }];
const MODEL = "deepseek-v4-1-flash-1017";
const fp = crypto
  .createHash("sha1")
  .update(
    JSON.stringify(
      [{ name: TOOL.function.name, description: TOOL.function.description, inputSchema: TOOL.function.parameters }]
        .map((t) => [t.name, t.description, t.inputSchema])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    ),
  )
  .digest("hex");
const CONV_KEY = conversationKey(ONE_ASK, `${MODEL}\0${fp}`);
const storedSession = (messages, id = "sess-pre", token = "tok-pre") => ({
  sessionId: id,
  messagesJson: JSON.stringify(messages),
  busy: false,
  mcpToken: token,
});

afterEach(() => setAcpClientForTests(null));

afterAll(() => {
  const missing = Object.keys(SPEC).filter((id) => !covered.has(id));
  expect(missing, `transitions with no scenario evidence: ${missing.join(", ")}`).toEqual([]);
});

describe("turn controller FSM", () => {
  test("fresh text turn: select-fresh → deliver", async () => {
    const r = await run(new FakeAcp([dialed("hello")]), body(ONE_ASK));
    expectTransitions(r, ["SELECT_FRESH", "DELIVER_TEXT"]);
  });

  test("fresh tool turn: select-fresh → relay", async () => {
    const r = await run(new FakeAcp([capture("")]), body(ONE_ASK));
    expectTransitions(r, ["SELECT_FRESH", "RELAY_CALLS"]);
    expect(r.out.toolCalls).toHaveLength(1);
  });

  test("parallel_tool_calls:false relays the first of two", async () => {
    const two = (turn) => {
      mcpInit(turn);
      mcpCall(turn, "write", { path: "a", content: "1" });
      mcpCall(turn, "write", { path: "b", content: "2" });
      return {};
    };
    const r = await run(new FakeAcp([two]), body(ONE_ASK, { parallel_tool_calls: false }));
    expectTransitions(r, ["RELAY_FIRST_ONLY", "RELAY_CALLS"]);
    expect(r.out.toolCalls).toHaveLength(1);
  });

  test("stop sequence trims delivered text", async () => {
    const r = await run(new FakeAcp([dialed("hello STOP world")]), body(ONE_ASK, { stop: ["STOP"] }));
    expectTransitions(r, ["STOP_TRIM"]);
    expect(r.out.contents).toEqual(["hello "]);
  });

  test("tool_choice:none delivers instead of retrying", async () => {
    const r = await run(new FakeAcp([bypassed("Access blocked.")]), body(ONE_ASK, { tool_choice: "none" }));
    expectTransitions(r, ["TOOLCHOICE_NONE_DELIVER"]);
  });

  test("bypass → retry → relay next attempt", async () => {
    const r = await run(new FakeAcp([bypassed("Access blocked."), capture("writing")]), body(ONE_ASK));
    expectTransitions(r, ["RETRY_BYPASS", "RELAY_CALLS"]);
    expect(r.fake.prompts).toHaveLength(2);
  });

  test("bypass ×3 → child restart → give up (bypass message)", async () => {
    const r = await run(new FakeAcp([bypassed("x"), bypassed("x"), bypassed("x")]), body(ONE_ASK));
    expectTransitions(r, ["RETRY_BYPASS", "CHILD_RESTART", "GIVEUP_BYPASS"]);
    expect(r.out.contents).toEqual([]);
  });

  test("lost ×3 → child restart → give up (lost message)", async () => {
    const r = await run(new FakeAcp([foreignNoDial("x"), foreignNoDial("x"), foreignNoDial("x")]), body(ONE_ASK));
    expectTransitions(r, ["RETRY_LOST", "CHILD_RESTART", "GIVEUP_LOST"]);
    expect(r.out.contents).toEqual([]);
  });

  test("prompt rejected on a fresh session ends with an error", async () => {
    const boom = () => {
      throw new Error("boom");
    };
    const r = await run(new FakeAcp([boom]), body(ONE_ASK));
    expectTransitions(r, ["ERROR_FRESH"]);
  });

  test("prompt rejected on a continuation rebuilds once and recovers", async () => {
    const boomOnce = () => {
      throw new Error("boom");
    };
    const fake = new FakeAcp([boomOnce, dialed("recovered")]);
    fake.sessions.set(CONV_KEY, storedSession(ONE_ASK));
    const r = await run(fake, body(ONE_ASK));
    expectTransitions(r, ["SELECT_CONTINUATION", "REBUILD_ONCE", "DELIVER_TEXT"]);
    expect(fake.prompts[0].sessionId).toBe("sess-pre");
    expect(r.out.contents).toEqual(["recovered"]);
  });

  test("continuation bypass carries the (continuation) trace", async () => {
    const first = new FakeAcp([dialed("ok")]);
    await run(first, body(ONE_ASK));
    const longer = [...ONE_ASK, { role: "assistant", content: "ok" }, { role: "user", content: "now write it" }];
    const fake = new FakeAcp([bypassed("Access blocked."), capture("writing")]);
    for (const [k, v] of first.sessions) fake.sessions.set(k, v);
    const r = await run(fake, body(longer));
    expectTransitions(r, ["SELECT_CONTINUATION", "RETRY_BYPASS_CONT", "RELAY_CALLS"]);
  });

  test("a shorter view of a stored session keeps the stored one and drops only its own", async () => {
    const fake = new FakeAcp([dialed("answer")]);
    const five = [
      ...ONE_ASK,
      { role: "assistant", content: "1" },
      { role: "user", content: "2" },
      { role: "assistant", content: "3" },
    ];
    fake.sessions.set(CONV_KEY, storedSession(five));
    const r = await run(fake, body(ONE_ASK));
    expectTransitions(r, ["SELECT_KEEP_STORED", "DELIVER_TEXT"]);
    expect(fake.sessions.has(CONV_KEY)).toBe(true);
    expect(fake.dropped).toEqual(["sess-1"]);
  });

  test("a non-prefix longer view replaces the stored session", async () => {
    const fake = new FakeAcp([dialed("fresh answer")]);
    fake.sessions.set(CONV_KEY, storedSession([ONE_ASK[0], { role: "assistant", content: "old" }]));
    const replaced = [...ONE_ASK, { role: "assistant", content: "other" }, { role: "user", content: "again" }];
    const r = await run(fake, body(replaced));
    expectTransitions(r, ["SELECT_REPLACE", "DELIVER_TEXT"]);
    expect(fake.forgotten).toHaveLength(1);
  });

  test("abort before the first attempt ends with the abort error", async () => {
    const controller = new AbortController();
    controller.abort();
    const r = await run(new FakeAcp([dialed("never")]), body(ONE_ASK), { signal: controller.signal });
    expectTransitions(r, ["ABORT"]);
    expect(r.fake.prompts).toHaveLength(0);
  });
});
