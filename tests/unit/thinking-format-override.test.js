import { describe, expect, it } from "vitest";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { stripUnsupportedParams } from "../../open-sse/translator/concerns/paramSupport.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

// A custom OpenAI-compatible node that proxies a strict upstream (e.g. Mistral):
// the model name matches the DeepSeek capability patterns, but the host rejects
// the Chat-shaped `thinking` field.
const strictProvider = "openai-compatible-chat-mistral-test";
const model = "deepseek-v4-1-flash-1017";

describe("provider-level thinkingFormat override", () => {
  it("keeps reasoning_effort when the connection declares openai", () => {
    const body = { reasoning_effort: "high", max_tokens: 1024 };
    applyThinking(FORMATS.OPENAI, model, body, strictProvider, undefined, "openai");
    expect(body.thinking).toBeUndefined();
    expect(body.reasoning_effort).toBe("high");
  });

  it("ignores the override when the model cannot reason", () => {
    const body = { reasoning_effort: "high" };
    applyThinking(FORMATS.OPENAI, "codestral-latest", body, strictProvider, undefined, "openai");
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.thinking).toBeUndefined();
  });
});

describe("custom OpenAI-compatible nodes speak the OpenAI wire", () => {
  // Regardless of the model NAME (deepseek-* matches the family pattern), a custom
  // openai-compatible chat node has no thinkingFormat override and must NOT emit the
  // DeepSeek `thinking` object — that is what leaked to Mistral and returned 422.
  it("emits reasoning_effort, never thinking, for a custom node", () => {
    const body = { reasoning_effort: "high" };
    applyThinking(FORMATS.OPENAI, model, body, strictProvider);
    expect(body.thinking).toBeUndefined();
    expect(body.reasoning_effort).toBe("high");
  });

  it("host-scoped strip removes a stray thinking object for a mistral-host node", () => {
    const body = { messages: [{ role: "user", content: "hi" }], thinking: { type: "enabled" }, reasoning_effort: "high" };
    stripUnsupportedParams(strictProvider, model, body, { providerSpecificData: { baseUrl: "https://api.mistral.ai/v1" } });
    expect(body.thinking).toBeUndefined();
    expect(body.reasoning_effort).toBe("high");
  });

  it("does not touch thinking for a non-mistral host", () => {
    const body = { messages: [{ role: "user", content: "hi" }], thinking: { type: "enabled" } };
    stripUnsupportedParams(strictProvider, model, body, { providerSpecificData: { baseUrl: "https://api.example.com/v1" } });
    expect(body.thinking).toEqual({ type: "enabled" });
  });
});
