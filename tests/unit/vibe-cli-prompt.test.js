import { describe, it, expect } from "vitest";
import {
  buildSystemBlock,
  buildConnectorReminder,
  buildPromptText,
  buildDeltaPromptText,
  conversationKey,
  isPrefixOf,
} from "../../open-sse/executors/vibe-cli.js";

const echoTool = {
  type: "function",
  function: {
    name: "probe_echo",
    description: "Echo text back",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
};

describe("vibe-cli prompt building", () => {
  it("describes the connector and every client tool", () => {
    const block = buildSystemBlock([echoTool]);
    expect(block).toContain("mcp_r9");
    expect(block).toContain("run_typescript");
    expect(block).toContain("tools.mcp_r9.<toolName>");
    expect(block).toContain("probe_echo");
    expect(block).toContain('"required":["text"]');
  });

  it("emits nothing without tools", () => {
    expect(buildSystemBlock([])).toBe("");
  });

  it("restates the connector contract on a continuation without the schemas", () => {
    const reminder = buildConnectorReminder([echoTool]);
    expect(reminder).toContain("tools.mcp_r9.<toolName>");
    expect(reminder).toContain("probe_echo");
    expect(reminder).not.toContain("input schema");
    expect(buildConnectorReminder([])).toBe("");
  });

  it("flattens OpenAI tool calls and results", () => {
    const text = buildPromptText([
      { role: "system", content: "be nice" },
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "calling",
        tool_calls: [{ id: "c1", function: { name: "probe_echo", arguments: '{"text":"x"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "done" },
    ]);
    expect(text).toContain("[System]\nbe nice");
    expect(text).toContain("[Tool call probe_echo id=c1]");
    expect(text).toContain('[Tool result id=c1]\ndone');
  });

  it("skips assistant turns in a continuation delta", () => {
    const delta = buildDeltaPromptText([
      { role: "assistant", content: "already said", tool_calls: [{ id: "c1", function: { name: "t", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "result" },
    ]);
    expect(delta).not.toContain("already said");
    expect(delta).toContain("[Tool result id=c1]\nresult");
  });

  it("keeps one conversation key across turns", () => {
    const base = [
      { role: "system", content: "sys" },
      { role: "user", content: "first" },
    ];
    const later = [...base, { role: "assistant", content: "hi" }, { role: "user", content: "next" }];
    expect(conversationKey(base)).toBe(conversationKey(later));
    expect(conversationKey(base, "")).toBe(conversationKey(base));
  });

  it("splits the key when the model or tool fingerprint changes", () => {
    const base = [
      { role: "system", content: "sys" },
      { role: "user", content: "first" },
    ];
    const a = conversationKey(base, "model-a\0tools-1");
    expect(conversationKey(base, "model-a\0tools-1")).toBe(a);
    expect(conversationKey(base, "model-b\0tools-1")).not.toBe(a);
    expect(conversationKey(base, "model-a\0tools-2")).not.toBe(a);
  });

  it("ignores gateway saver instructions appended to the system prompt", async () => {
    const { CAVEMAN_PROMPTS } = await import("../../open-sse/rtk/cavemanPrompts.js");
    const base = [
      { role: "system", content: "sys" },
      { role: "user", content: "first" },
    ];
    const withSaver = [
      { role: "system", content: `sys\n\n${CAVEMAN_PROMPTS.full}` },
      { role: "user", content: "first" },
    ];
    expect(conversationKey(withSaver)).toBe(conversationKey(base));
    expect(conversationKey(withSaver, "m\0t")).toBe(conversationKey(base, "m\0t"));
  });

  it("detects a strict transcript prefix", () => {
    const stored = JSON.stringify([{ role: "user", content: "a" }]);
    expect(isPrefixOf(stored, [{ role: "user", content: "a" }, { role: "user", content: "b" }])).toBe(true);
    expect(isPrefixOf(stored, [{ role: "user", content: "different" }])).toBe(false);
    expect(isPrefixOf(stored, [])).toBe(false);
  });
});
