import { afterEach, describe, expect, it } from "vitest";
import { HARNESS_ENV, setAcpClientForTests, VibeCliExecutor } from "open-sse/executors/vibe-cli.js";
import { body, FakeAcp, mcpCall, mcpInit } from "./helpers/vibe-turn-harness.js";

const ASK = [{ role: "user", content: "write notes.txt" }];
const CANCELLED = { stopReason: "cancelled", usage: { inputTokens: 17003, outputTokens: 250, totalTokens: 17253, cachedReadTokens: 16896 } };

afterEach(() => {
  setAcpClientForTests(null);
});

// Like the real harness: session/prompt settles only after session/cancel.
class CancellingAcp extends FakeAcp {
  constructor(settle, extra) {
    super([(turn) => new Promise((resolve, reject) => {
      this.settle = () => settle({ resolve, reject, turn });
      mcpInit(turn);
      mcpCall(turn, "write", { path: "a.txt", content: "ok" });
      extra?.(turn);
    })]);
  }
  cancel() {
    super.cancel();
    this.settle();
  }
}

async function relay(fake, { signal } = {}) {
  setAcpClientForTests(fake);
  const { response } = await new VibeCliExecutor().execute({ model: "m", body: body(ASK), stream: true, signal, log: { info() {} } });
  const text = await response.text();
  const chunks = text.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
  return {
    done: text.trim().endsWith("[DONE]"),
    errors: chunks.filter((c) => c.error),
    calls: chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []),
    content: chunks.map((c) => c.choices?.[0]?.delta?.content || "").join(""),
    finishes: chunks.map((c) => c.choices?.[0]?.finish_reason).filter(Boolean),
    usage: chunks.map((c) => c.usage).filter(Boolean),
  };
}

function expectRelayed(out) {
  expect(out.done).toBe(true);
  expect(out.errors).toEqual([]);
  expect(out.calls).toHaveLength(1);
  expect(out.finishes).toEqual(["tool_calls"]);
  expect(out.usage).toHaveLength(1);
}

describe("usage of a relayed tool call", () => {
  it("reports the usage of the cancelled harness turn", async () => {
    const out = await relay(new CancellingAcp(({ resolve }) => setTimeout(() => resolve(CANCELLED), 50)));
    expectRelayed(out);
    expect(out.usage[0]).toMatchObject({ prompt_tokens: 17003, completion_tokens: 250, total_tokens: 17253, cached_tokens: 16896, estimated: false });
  });

  it("falls back to an estimate when the harness never answers", async () => {
    const started = Date.now();
    const out = await relay(new CancellingAcp(() => {}));
    expectRelayed(out);
    expect(out.usage[0].estimated).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("keeps the relayed call when the harness then fails, without retrying", async () => {
    const fake = new CancellingAcp(({ reject }) => reject(new Error("boom")));
    expectRelayed(await relay(fake));
    expect(fake.prompts).toHaveLength(1);
  });

  it("ends as tool_calls when the client aborts after the relay", async () => {
    const ac = new AbortController();
    expectRelayed(await relay(new CancellingAcp(() => ac.abort()), { signal: ac.signal }));
  });

  it("drops late calls and text from the cancelled turn", async () => {
    const out = await relay(new CancellingAcp(({ resolve, turn }) => {
      mcpCall(turn, "write", { path: "late.txt", content: "no" });
      turn.onUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "late" } });
      setTimeout(() => resolve(CANCELLED), 300);
    }));
    expectRelayed(out);
    expect(out.content).not.toContain("late");
  });
});

describe("HARNESS_ENV", () => {
  it("allows only the connector's tools", () => {
    expect(JSON.parse(HARNESS_ENV.VIBE_ENABLED_TOOLS)).toEqual(["r9_*"]);
  });

  it("holds only string values, as spawn requires", () => {
    expect(Object.values(HARNESS_ENV).every((v) => typeof v === "string")).toBe(true);
  });
});
