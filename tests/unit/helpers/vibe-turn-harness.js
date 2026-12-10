// Shared harness: drives the real VibeCliExecutor turn loop with a scripted
// ACP client, through the real MCP handler. Scenario tests and the FSM
// coverage test import from here so all coverage claims rest on one harness.
import { handleMcpRequest, setAcpClientForTests, VibeCliExecutor } from "open-sse/executors/vibe-cli.js";

export class FakeAcp {
  constructor(script) {
    this.script = script;
    this.sessions = new Map();
    this.prompts = [];
    this.thinking = [];
    this.captures = [];
    this.dropped = [];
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
    const capture = turn.capture;
    turn.capture = (c) => {
      this.captures.push(c);
      capture(c);
    };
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
  dropSession(id) {
    this.dropped.push(id);
  }
  cancel() {
    this.cancels += 1;
  }
  _stopChild() {
    this.childRestarts += 1;
  }
}

export const TOOL = {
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

export const body = (messages, extra = {}) => ({
  model: "deepseek-v4-1-flash-1017",
  stream: false,
  tool_choice: "auto",
  tools: [TOOL],
  messages,
  ...extra,
});

export function parseSse(text) {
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

// Invariants every scenario must satisfy, asserted inside run().
function assertInvariants(out, fake) {
  if (!out.done) throw new Error("invariant: stream never terminated with [DONE]");
  const terminals = out.errors.length + out.finishes.length;
  if (out.errors.length > 1) throw new Error(`invariant: ${out.errors.length} terminal errors`);
  if (out.errors.length === 1 && out.finishes.length > 0) {
    throw new Error("invariant: error frame and finish frame both present");
  }
  if (terminals === 0) throw new Error("invariant: no error and no finish reason");
  if (fake.prompts.length > 3) throw new Error(`invariant: ${fake.prompts.length} attempts (max 3)`);
  if (out.toolCalls.length > 0 && fake.captures.length === 0) {
    throw new Error("invariant: a tool call was relayed without a captured client call");
  }
}

export async function run(fake, b, { signal } = {}) {
  setAcpClientForTests(fake);
  const trace = [];
  const log = { info: (_tag, message) => trace.push(String(message)) };
  const { response } = await new VibeCliExecutor().execute({
    model: b.model,
    body: b,
    signal,
    stream: b.stream,
    log,
  });
  const out = parseSse(await response.text());
  assertInvariants(out, fake);
  return { out, trace, fake };
}

// ── attempt scripts ──────────────────────────────────────────────────────────
// Each step drives one attempt the way the harness would. MCP contact goes
// through the real HTTP handler, so its side effects are exercised too.
const mcpRes = () => ({ writeHead() {}, end() {} });
export const mcpInit = (turn) =>
  handleMcpRequest(turn, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, mcpRes());
export const mcpCall = (turn, name, args) =>
  handleMcpRequest(turn, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, mcpRes());

// bypassed: connector dialed (eager initialize) but the model ran a builtin
// and never called a client tool. foreignNoDial: builtin with no MCP contact.
export const bypassed = (text, kind = "execute") => (turn) => {
  mcpInit(turn);
  turn.onUpdate({ sessionUpdate: "tool_call", kind });
  if (text) turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text } });
  return {};
};
export const foreignNoDial = (text, kind = "execute") => (turn) => {
  turn.onUpdate({ sessionUpdate: "tool_call", kind });
  if (text) turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text } });
  return {};
};
export const dialed = (text) => (turn) => {
  mcpInit(turn);
  if (text) turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text } });
  return {};
};
export const capture = (text, name = "write", args = { path: "a.txt", content: "ok" }) => (turn) => {
  mcpInit(turn);
  if (text) turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text } });
  mcpCall(turn, name, args);
  return {};
};
export const silent = (text) => (turn) => {
  if (text) turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text } });
  return {};
};
