import { describe, it, expect } from "vitest";
import { VibeAcpClient, resolveThinkingLevel } from "../../open-sse/executors/vibe-cli.js";

function makeClient(rpc) {
  const client = new VibeAcpClient({ info() {}, warn() {}, error() {} });
  client._rpc = rpc;
  return client;
}

const DEEPSEEK_LEVELS = ["off", "low", "high", "max"];

function options({ model = "deepseek-v4-1-flash-1017", thinking = "high", levels = DEEPSEEK_LEVELS } = {}) {
  return [
    { id: "mode", type: "select", currentValue: "accept-edits", options: [{ value: "ask" }, { value: "accept-edits" }] },
    {
      id: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "deepseek-v4-1-flash-1017", _meta: { thinking_levels: DEEPSEEK_LEVELS } },
        { value: "mistral-large-4-0", _meta: { thinking_levels: levels } },
      ],
    },
    { id: "thinking", type: "select", currentValue: thinking, options: [{ value: "off" }, { value: "low" }, { value: "high" }, { value: "max" }] },
  ];
}

describe("resolveThinkingLevel", () => {
  it("defaults to high when the client asks for nothing", () => {
    expect(resolveThinkingLevel({ supported: DEEPSEEK_LEVELS })).toBe("high");
  });

  it("maps client levels", () => {
    expect(resolveThinkingLevel({ requested: "minimal", supported: DEEPSEEK_LEVELS })).toBe("off");
    expect(resolveThinkingLevel({ requested: "low", supported: DEEPSEEK_LEVELS })).toBe("low");
    expect(resolveThinkingLevel({ requested: "max", supported: DEEPSEEK_LEVELS })).toBe("max");
  });

  it("falls back to high when the model lacks the requested level", () => {
    expect(resolveThinkingLevel({ requested: "medium", supported: DEEPSEEK_LEVELS })).toBe("high");
    expect(resolveThinkingLevel({ requested: "medium", supported: ["off", "medium", "high"] })).toBe("medium");
    expect(resolveThinkingLevel({ requested: "low", supported: ["off", "high"] })).toBe("high");
  });

  it("falls back to the closest supported level", () => {
    expect(resolveThinkingLevel({ requested: "ultra", supported: ["off"] })).toBe("off");
  });
});

describe("VibeAcpClient thinking", () => {
  it("forces thinking to high when the session default is lower", async () => {
    const calls = [];
    const client = makeClient(async (method, params) => {
      calls.push([method, params?.configId, params?.value]);
      if (method === "session/new") return { sessionId: "s1", configOptions: options({ thinking: "low" }) };
      if (method === "session/set_config_option" && params.configId === "thinking") {
        return { configOptions: options({ thinking: params.value }) };
      }
      return {};
    });
    await client.openSession({ cwd: "/tmp", mcpUrl: null, model: "deepseek-v4-1-flash-1017", turn: {} });
    expect(calls).toContainEqual(["session/set_config_option", "thinking", "high"]);
    expect(client.thinking.get("s1").level).toBe("high");
  });

  it("does not write thinking when it is already high", async () => {
    const calls = [];
    const client = makeClient(async (method) => {
      calls.push(method);
      if (method === "session/new") return { sessionId: "s1", configOptions: options({ thinking: "high" }) };
      return {};
    });
    await client.openSession({ cwd: "/tmp", mcpUrl: null, model: "deepseek-v4-1-flash-1017", turn: {} });
    expect(calls).not.toContain("session/set_config_option");
  });

  it("re-applies thinking after a model change resets it, model first", async () => {
    const calls = [];
    const client = makeClient(async (method, params) => {
      calls.push([method, params?.configId, params?.value]);
      if (method === "session/new") return { sessionId: "s1", configOptions: options({ model: "deepseek-v4-1-flash-1017", thinking: "high" }) };
      if (method === "session/set_config_option" && params.configId === "model") {
        return { configOptions: options({ model: params.value, thinking: "low", levels: ["low", "medium", "high"] }) };
      }
      if (method === "session/set_config_option" && params.configId === "thinking") {
        return { configOptions: options({ model: "mistral-large-4-0", thinking: params.value }) };
      }
      return {};
    });
    await client.openSession({ cwd: "/tmp", mcpUrl: null, model: "mistral-large-4-0", turn: {}, reasoningEffort: "medium" });
    const writes = calls.filter((c) => c[0] === "session/set_config_option");
    expect(writes).toEqual([
      ["session/set_config_option", "model", "mistral-large-4-0"],
      ["session/set_config_option", "thinking", "medium"],
    ]);
  });

  it("honours a client reasoning_effort within the model's levels", async () => {
    const calls = [];
    const client = makeClient(async (method, params) => {
      calls.push([method, params?.configId, params?.value]);
      if (method === "session/new") return { sessionId: "s1", configOptions: options({ thinking: "high" }) };
      if (method === "session/set_config_option") return { configOptions: options({ thinking: params.value }) };
      return {};
    });
    await client.openSession({ cwd: "/tmp", mcpUrl: null, model: "deepseek-v4-1-flash-1017", turn: {}, reasoningEffort: "max" });
    expect(calls).toContainEqual(["session/set_config_option", "thinking", "max"]);
  });

  // Fake harness. shared=true is Vibe < 3.2.5 (a write moves every session),
  // shared=false is 3.2.5+ (a write stays in its own session).
  async function twoSessions({ shared }) {
    const actual = {};
    const writes = [];
    let n = 0;
    const client = makeClient(async (method, params) => {
      if (method === "session/new") {
        const sessionId = `s${++n}`;
        actual[sessionId] = "high";
        return { sessionId, configOptions: options() };
      }
      if (method === "session/set_config_option") {
        writes.push([params.sessionId, params.value]);
        for (const id of shared ? Object.keys(actual) : [params.sessionId]) actual[id] = params.value;
        return { configOptions: options({ thinking: params.value }) };
      }
      return {};
    });
    const open = () => client.openSession({ cwd: "/tmp", mcpUrl: null, model: "deepseek-v4-1-flash-1017", turn: {} });
    await open();
    await open();
    return { client, actual, writes };
  }

  it.each([true, false])("gives each session its own level when turns interleave (shared=%s)", async (shared) => {
    const { client, actual } = await twoSessions({ shared });
    const turns = [["s1", "max"], ["s2", "max"], ["s2", null], ["s1", null], ["s1", "max"], ["s2", null], ["s1", "max"]];
    for (const [id, requested] of turns) {
      await client.applyThinking(id, requested);
      expect(actual[id]).toBe(requested || "high");
    }
  });

  it("does not repeat a write for a session already at its level", async () => {
    const { client, writes } = await twoSessions({ shared: false });
    await client.applyThinking("s1", "max");
    await client.applyThinking("s1", "max");
    expect(writes).toEqual([["s1", "max"]]);
  });

  it("ignores sessions without a thinking option and forgets dropped ones", async () => {
    const { client, writes } = await twoSessions({ shared: false });
    client.dropSession("s1");
    await client.applyThinking("s1", "max");
    expect(writes).toEqual([]);
    expect(client.thinking.has("s1")).toBe(false);
  });
});
