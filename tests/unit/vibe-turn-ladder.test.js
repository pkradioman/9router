import { afterEach, describe, expect, test } from "vitest";
import { handleMcpRequest, setAcpClientForTests, VibeCliExecutor } from "open-sse/executors/vibe-cli.js";

// Drives the real executor turn loop with a scripted ACP client. The unit
// tests in vibe-mcp-connector cover the pure decision functions; this suite
// covers the ladder they feed — what the client actually receives per attempt.
class FakeAcp {
  constructor(script) {
    this.script = script;
    this.sessions = new Map();
    this.prompts = [];
    this.thinking = [];
    this.opens = 0;
    this.childRestarts = 0;
    this.cancels = 0;
    this.forgotten = [];
    this._attempt = 0;
  }
  async ensure() {}
  async openSession() {
    this.opens += 1;
    return `sess-${this.opens}`;
  }
  async applyThinking(_sessionId, level) {
    this.thinking.push(level ?? null);
  }
  async prompt(sessionId, promptText, turn) {
    this.prompts.push({ sessionId, promptText });
    const step = this.script[Math.min(this._attempt, this.script.length - 1)];
    this._attempt += 1;
    return (await step(turn)) ?? {};
  }
  remember(key, sess) {
    this.sessions.set(key, sess);
  }
  forget(key) {
    this.forgotten.push(key);
    this.sessions.delete(key);
  }
  detachTurn() {}
  dropSession() {}
  cancel() {
    this.cancels += 1;
  }
  _stopChild() {
    this.childRestarts += 1;
  }
}

const TOOL = {
  type: "function",
  function: {
    name: "write",
    description: "Write a file on the client machine",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
};

const body = (messages, extra = {}) => ({
  model: "deepseek-v4-1-flash-1017",
  stream: false,
  tool_choice: "auto",
  tools: [TOOL],
  messages,
  ...extra,
});

function parseSse(text) {
  const events = text.split("\n\n").filter(Boolean).map((e) => e.replace(/^data: /, ""));
  const chunks = events.filter((e) => e !== "[DONE]").map((e) => JSON.parse(e));
  const choices = chunks.filter((c) => c.choices).map((c) => c.choices[0]);
  return {
    done: events.includes("[DONE]"),
    errors: chunks.filter((c) => c.error).map((c) => c.error.message),
    contents: choices.map((c) => c.delta?.content).filter((c) => typeof c === "string" && c.length > 0),
    toolCalls: choices.flatMap((c) => c.delta?.tool_calls || []),
    finishes: choices.map((c) => c.finish_reason).filter(Boolean),
  };
}

async function run(fake, b, signal) {
  setAcpClientForTests(fake);
  const { response } = await new VibeCliExecutor().execute({ model: b.model, body: b, signal, stream: b.stream });
  return parseSse(await response.text());
}

// Attempt scripts: each step drives the turn the way the harness would. MCP
// contact goes through the real HTTP handler, so this also covers its wiring
// (initialize side effects, ack shape), not a field assignment.
const mcpRes = () => ({ writeHead() {}, end() {} });
const mcpInit = (turn) =>
  handleMcpRequest(turn, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, mcpRes());
const mcpCall = (turn, name, args) =>
  handleMcpRequest(turn, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, mcpRes());

// `bypassed` = connector dialed (eager initialize) but the model ran a builtin
// and never called a client tool. `foreignNoDial` = builtin with no MCP contact
// at all (the lost-connector signal).
const bypassed = (text) => (turn) => {
  mcpInit(turn);
  turn.onUpdate({ sessionUpdate: "tool_call", kind: "execute" });
  if (text) turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text } });
  return {};
};
const foreignNoDial = (text) => (turn) => {
  turn.onUpdate({ sessionUpdate: "tool_call", kind: "execute" });
  if (text) turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text } });
  return {};
};
const dialed = (text) => (turn) => {
  mcpInit(turn);
  if (text) turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text } });
  return {};
};
const capture = (text, name = "write", args = { path: "a.txt", content: "ok" }) => (turn) => {
  mcpInit(turn);
  if (text) turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text } });
  mcpCall(turn, name, args);
  return {};
};

const ONE_ASK = [{ role: "user", content: "write notes.txt, then reply DONE" }];

afterEach(() => setAcpClientForTests(null));

describe("bypass ladder", () => {
  test("a builtin-only attempt is retried with the notice, and its text never reaches the client", async () => {
    const fake = new FakeAcp([bypassed("Access blocked. The tools are denied."), capture("writing now")]);
    const out = await run(fake, body(ONE_ASK));

    expect(fake.prompts).toHaveLength(2);
    expect(fake.prompts[1].promptText).toContain("built-in tools");
    expect(fake.prompts[1].promptText).toContain("run_typescript");
    expect(out.contents).toEqual(["writing now"]);
    expect(out.toolCalls).toHaveLength(1);
    expect(out.toolCalls[0].function.name).toBe("write");
    expect(out.finishes.at(-1)).toBe("tool_calls");
    expect(out.errors).toEqual([]);
    expect(fake.childRestarts).toBe(0);
    // Thinking is re-asserted for every attempt.
    expect(fake.thinking).toHaveLength(2);
  });

  test("three builtin-only attempts end loud, with zero attempt text on the wire", async () => {
    const fake = new FakeAcp([bypassed("Access blocked."), bypassed("Access blocked."), bypassed("Access blocked.")]);
    const out = await run(fake, body(ONE_ASK));

    expect(fake.prompts).toHaveLength(3);
    expect(out.contents).toEqual([]);
    expect(out.toolCalls).toEqual([]);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0]).toContain("built-in tools the gateway denies");
    expect(out.done).toBe(true);
    expect(fake.childRestarts).toBe(1);
  });

  test("a builtin attempt followed by a delivered call in the same attempt is a valid turn", async () => {
    const fake = new FakeAcp([
      (turn) => {
        mcpInit(turn);
        turn.onUpdate({ sessionUpdate: "tool_call", kind: "execute" });
        turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "checking" } });
        mcpCall(turn, "write", { path: "x", content: "y" });
        return {};
      },
    ]);
    const out = await run(fake, body(ONE_ASK));

    expect(fake.prompts).toHaveLength(1);
    expect(out.toolCalls).toHaveLength(1);
    expect(out.finishes.at(-1)).toBe("tool_calls");
    expect(out.errors).toEqual([]);
  });

  test("tool_choice:none forbids calls, so builtin drift is not a retryable failure", async () => {
    const fake = new FakeAcp([bypassed("Access blocked.")]);
    const out = await run(fake, body(ONE_ASK, { tool_choice: "none" }));

    expect(fake.prompts).toHaveLength(1);
    expect(out.contents).toEqual(["Access blocked."]);
    expect(out.errors).toEqual([]);
    expect(out.finishes.at(-1)).toBe("stop");
  });
});

describe("connector-lost ladder", () => {
  test("a silent turn is not a loss unless the model attempted something", async () => {
    const textOnly = (text) => (turn) => {
      turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text } });
      return {};
    };
    const fake = new FakeAcp([textOnly("I will remember this.")]);
    const out = await run(fake, body(ONE_ASK));

    expect(fake.prompts).toHaveLength(1);
    expect(out.contents).toEqual(["I will remember this."]);
    expect(out.errors).toEqual([]);
  });

  test("a builtin attempt with no MCP contact escalates to a child restart, then gives up", async () => {
    const fake = new FakeAcp([foreignNoDial("Access blocked."), foreignNoDial("Access blocked."), foreignNoDial("Access blocked.")]);
    const out = await run(fake, body(ONE_ASK));

    expect(fake.prompts).toHaveLength(3);
    expect(out.contents).toEqual([]);
    expect(out.errors[0]).toContain("did not register the MCP connector");
    expect(fake.childRestarts).toBe(1);
  });
});

describe("delivery", () => {
  test("a text answer in a tools turn is delivered exactly once", async () => {
    const fake = new FakeAcp([dialed("hello")]);
    const out = await run(fake, body(ONE_ASK));

    expect(out.contents).toEqual(["hello"]);
    expect(out.finishes).toEqual(["stop"]);
    expect(out.errors).toEqual([]);
  });

  test("a stop sequence trims held text and ends the turn even with tools offered", async () => {
    const fake = new FakeAcp([dialed("hello STOP world")]);
    const out = await run(fake, body(ONE_ASK, { stop: ["STOP"] }));

    expect(out.contents).toEqual(["hello "]);
    expect(out.finishes).toEqual(["stop"]);
    expect(fake.prompts).toHaveLength(1);
    expect(out.errors).toEqual([]);
  });

  test("preamble text before a client call is delivered once, before the call", async () => {
    const fake = new FakeAcp([capture("let me check", "write", { path: "a", content: "b" })]);
    const out = await run(fake, body(ONE_ASK));

    expect(out.contents).toEqual(["let me check"]);
    expect(out.toolCalls).toHaveLength(1);
    expect(out.finishes).toEqual(["tool_calls"]);
  });

  test("multiple tools/call in one attempt relay every call", async () => {
    const fake = new FakeAcp([
      (turn) => {
        mcpInit(turn);
        mcpCall(turn, "write", { path: "a", content: "1" });
        mcpCall(turn, "write", { path: "b", content: "2" });
        return {};
      },
    ]);
    const out = await run(fake, body(ONE_ASK));

    expect(out.toolCalls).toHaveLength(2);
    expect(JSON.parse(out.toolCalls[1].function.arguments)).toEqual({ path: "b", content: "2" });
  });

  test("parallel_tool_calls:false relays only the first call", async () => {
    const fake = new FakeAcp([
      (turn) => {
        mcpInit(turn);
        mcpCall(turn, "write", { path: "a", content: "1" });
        mcpCall(turn, "write", { path: "b", content: "2" });
        return {};
      },
    ]);
    const out = await run(fake, body(ONE_ASK, { parallel_tool_calls: false }));

    expect(out.toolCalls).toHaveLength(1);
  });
});

describe("abort", () => {
  test("an abort mid-attempt ends with the abort error and no attempt text", async () => {
    let release;
    const fake = new FakeAcp([
      (turn) => {
        turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "half an answer" } });
        return new Promise((resolve) => {
          release = () => resolve({});
        });
      },
    ]);
    const controller = new AbortController();
    setAcpClientForTests(fake);
    const pending = new VibeCliExecutor().execute({ model: "m", body: body(ONE_ASK), signal: controller.signal, stream: false });
    await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    release();
    const out = parseSse(await (await pending).response.text());

    expect(out.errors).toEqual(["Request aborted"]);
    expect(out.contents).toEqual([]);
    expect(fake.prompts).toHaveLength(1);
    expect(fake.cancels).toBe(1);
  });
});

describe("continuation", () => {
  test("a continuation that bypasses forgets the session and retries fresh with the notice", async () => {
    const first = new FakeAcp([dialed("ok")]);
    await run(first, body(ONE_ASK));
    expect(first.opens).toBe(1);

    // Same conversation (same first user message), one more exchange.
    const longer = [...ONE_ASK, { role: "assistant", content: "ok" }, { role: "user", content: "now write it" }];
    const fake = new FakeAcp([bypassed("Access blocked."), capture("writing")]);
    // Reuse the remembered session from the first client instance.
    for (const [k, v] of first.sessions) fake.sessions.set(k, v);
    const out = await run(fake, body(longer));

    expect(fake.prompts[0].sessionId).toBe("sess-1");
    expect(fake.prompts).toHaveLength(2);
    expect(fake.prompts[1].promptText).toContain("built-in tools");
    expect(fake.forgotten).toHaveLength(1);
    expect(fake.opens).toBe(1); // fake counter starts at 0; one fresh session
    expect(out.toolCalls).toHaveLength(1);
    expect(out.contents).toEqual(["writing"]);
  });
});
