import { describe, it, expect } from "vitest";
import { VibeAcpClient } from "../../open-sse/executors/vibe-cli.js";

function makeClient(rpc) {
  const client = new VibeAcpClient({ info() {}, warn() {}, error() {} });
  client._rpc = rpc;
  return client;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("vibe ACP turn serialization", () => {
  it("never runs two session/prompt RPCs at once", async () => {
    let active = 0;
    let maxActive = 0;
    const client = makeClient(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(20);
      active -= 1;
      return {};
    });
    await Promise.all([
      client.prompt("s1", "call probe_1 with pa", {}),
      client.prompt("s2", "call probe_2 with pb", {}),
    ]);
    expect(maxActive).toBe(1);
  });

  it("holds session/new behind an in-flight prompt", async () => {
    const order = [];
    const client = makeClient(async (method) => {
      order.push(`start ${method}`);
      await sleep(15);
      order.push(`end ${method}`);
      if (method === "session/new") return { sessionId: "s1" };
      return {};
    });
    const promptRun = client.prompt("s1", "long turn", {});
    await sleep(1);
    const sessionRun = client.openSession({ cwd: "/tmp", mcpUrl: null, model: null, turn: {} });
    await Promise.all([promptRun, sessionRun]);
    expect(order).toEqual([
      "start session/prompt",
      "end session/prompt",
      "start session/new",
      "end session/new",
      "start session/set_mode",
      "end session/set_mode",
    ]);
  });

  it("keeps the queue moving after a failed turn", async () => {
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      if (calls === 1) throw new Error("ACP boom");
      return {};
    });
    await expect(client.prompt("s1", "a", {})).rejects.toThrow("ACP boom");
    await expect(client.prompt("s2", "b", {})).resolves.toEqual({});
    expect(calls).toBe(2);
  });
});
