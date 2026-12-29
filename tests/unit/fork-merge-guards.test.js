// Fork behaviour that upstream merges have to keep.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sortData } from "@/shared/utils/usageGrouping.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { createStreamController } from "open-sse/utils/streamHandler.js";
import { getExecutor } from "open-sse/executors/index.js";
import codex from "open-sse/providers/registry/codex.js";

const src = (p) => readFileSync(resolve(import.meta.dirname, "../..", p), "utf8");

describe("fork guards", () => {
  it("does not load Google Analytics", () => {
    expect(src("src/app/layout.js")).not.toMatch(/GoogleAnalytics|G-LC959F603F/);
  });

  it("prefers stored component costs over the token-share split", () => {
    const [row] = sortData({ a: { promptTokens: 100, completionTokens: 100, cachedTokens: 50, cost: 1, inputCost: 0.1, cachedCost: 0.2, outputCost: 0.7 } }, {}, "cost", "desc");
    expect(row).toMatchObject({ inputCost: 0.1, cachedCost: 0.2, outputCost: 0.7 });
    const [old] = sortData({ a: { promptTokens: 100, completionTokens: 100, cachedTokens: 50, cost: 1 } }, {}, "cost", "desc");
    expect(old).toMatchObject({ inputCost: 0.25, cachedCost: 0.25, outputCost: 0.5 });
  });

  it("releases the pending request when upstream cuts the socket", () => {
    let finished = 0, closed = 0;
    const c = createStreamController({ onFinish: () => finished++, onUpstreamClose: () => closed++, log: { line() {}, errorLine() {} } });
    c.handleUpstreamClose(new Error("terminated"));
    c.handleComplete();
    expect([finished, closed]).toEqual([1, 1]);
  });

  it("keeps the Vibe capabilities and the Codex fast variants", () => {
    expect(getCapabilitiesForModel("vibe-cli", "deepseek-v4-1-flash-1017").vision).toBe(true);
    const ids = codex.models.map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(["gpt-6.3-astra", "gpt-6.2-sol[fast]"]));
  });

  // Mistral bills `call_source: "vibe_code"` to the Vibe budget; 9router is not Vibe.
  it("does not label Mistral API calls as Vibe", () => {
    const body = { model: "mistral-large-latest", messages: [{ role: "user", content: "hi" }] };
    const out = getExecutor("mistral").transformRequest("mistral-large-latest", body, false, { apiKey: "k" });
    expect(JSON.stringify(out)).not.toContain("call_source");
  });
});
