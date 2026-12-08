import { describe, it, expect } from "vitest";
import { VibeAcpClient } from "../../open-sse/executors/vibe-cli.js";

function makeClient(rpc) {
  const client = new VibeAcpClient({ info() {}, warn() {}, error() {} });
  client._rpc = rpc;
  return client;
}

function newSessionResult(sessionId, model) {
  return { sessionId, configOptions: [{ id: "model", currentValue: model }] };
}

describe("vibe openSession model handling", () => {
  it("skips set_config_option when session/new reports the requested model", async () => {
    const calls = [];
    const client = makeClient(async (method, params) => {
      calls.push(method);
      if (method === "session/new") return newSessionResult("s1", "model-a");
      return {};
    });
    await client.openSession({ cwd: "/tmp", mcpUrl: null, model: "model-a", turn: {} });
    expect(calls).not.toContain("session/set_config_option");
  });

  it("sets the model when it differs from the session default", async () => {
    const calls = [];
    const client = makeClient(async (method, params) => {
      calls.push([method, params?.value]);
      if (method === "session/new") return newSessionResult("s1", "model-a");
      return {};
    });
    await client.openSession({ cwd: "/tmp", mcpUrl: null, model: "model-b", turn: {} });
    expect(calls).toContainEqual(["session/set_config_option", "model-b"]);
  });

  it("serializes concurrent model writes", async () => {
    let active = 0;
    let maxActive = 0;
    const releases = [];
    const client = makeClient(async (method, params) => {
      if (method === "session/new") {
        return newSessionResult(`s-${Math.random()}`, "default-model");
      }
      if (method === "session/set_config_option") {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => releases.push(resolve));
        active -= 1;
      }
      return {};
    });
    const p1 = client.openSession({ cwd: "/tmp", mcpUrl: null, model: "m1", turn: {} });
    const p2 = client.openSession({ cwd: "/tmp", mcpUrl: null, model: "m2", turn: {} });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(releases).toHaveLength(1);
    releases[0]();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(releases).toHaveLength(2);
    releases[1]();
    await Promise.all([p1, p2]);
    expect(maxActive).toBe(1);
  });

  it("releases the lock when a write fails", async () => {
    let writes = 0;
    const client = makeClient(async (method) => {
      if (method === "session/new") return newSessionResult("s1", "default-model");
      if (method === "session/set_config_option") {
        writes += 1;
        throw new Error("ACP boom");
      }
      return {};
    });
    await client.openSession({ cwd: "/tmp", mcpUrl: null, model: "m1", turn: {} });
    await client.openSession({ cwd: "/tmp", mcpUrl: null, model: "m2", turn: {} });
    expect(writes).toBe(2);
  });
});
