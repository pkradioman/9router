import { describe, it, expect } from "vitest";
import { PROVIDER_MODELS, getModelUpstreamId } from "../../open-sse/config/providerModels.js";

import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

function codexEntry(id) {
  return (PROVIDER_MODELS["cx"] || []).find((m) => m.id === id);
}

describe("[fast] virtual models in the codex registry", () => {
  it("adds a [fast] variant for a fast-capable model", () => {
    const entry = codexEntry("gpt-6-astra[fast]");
    expect(entry).toBeTruthy();
    expect(entry.upstreamModelId).toBe("gpt-6-astra");
    expect(entry.fastTier).toBe(true);
  });

  it("keeps the base model listed exactly once", () => {
    const bases = (PROVIDER_MODELS["cx"] || []).filter((m) => m.id === "gpt-6-astra");
    expect(bases).toHaveLength(1);
  });

  it("does not tag review variants (review quota is not fast)", () => {
    expect(codexEntry("gpt-5.6-sol-review")?.fastTier).toBeUndefined();
  });

  it("does not tag non-fast models", () => {
    expect(codexEntry("gpt-daybreak-blue-latest")?.fastTier).toBeUndefined();
  });

  it("does not expand models that already carry a bracket", () => {
    const dup = (PROVIDER_MODELS["cx"] || []).filter((m) => m.id === "gpt-6-astra[1m][fast]");
    expect(dup).toHaveLength(0);
    expect(codexEntry("gpt-6-astra[1m]")).toBeTruthy();
  });

  it("resolves the [fast] variant to the bare upstream id", () => {
    const upstream = getModelUpstreamId("cx", "gpt-6-astra[fast]");
    expect(upstream).toBe("gpt-6-astra");
  });

  it("never produces a -fast suffix (real ids already end with -fast)", () => {
    const bareIds = (PROVIDER_MODELS["cx"] || []).map((m) => m.id).filter((id) => id.endsWith("-fast"));
    expect(bareIds).toHaveLength(0);
  });
});

describe("[fast] marker keeps the base model's capabilities", () => {
  it("inherits context and output limits from the base model", () => {
    const base = getCapabilitiesForModel("codex", "gpt-6-astra");
    const fast = getCapabilitiesForModel("codex", "gpt-6-astra[fast]");
    expect(fast.contextWindow).toBe(base.contextWindow);
    expect(fast.maxOutput).toBe(base.maxOutput);
  });

  it("[1m][fast] keeps the extended context window", () => {
    const extended = getCapabilitiesForModel("codex", "gpt-6-astra[1m]");
    const both = getCapabilitiesForModel("codex", "gpt-6-astra[1m][fast]");
    expect(extended.contextWindow).toBe(872000);
    expect(both.contextWindow).toBe(872000);
  });
});

describe("[fast] marker reaches the upstream as service_tier", () => {
  it("executor forwards priority and keeps client value winning", () => {
    const e = new CodexExecutor();
    const withMarker = e.transformRequest("gpt-6-astra", { model: "gpt-6-astra", input: "hi", service_tier: "priority" }, true, {});
    expect(withMarker.service_tier).toBe("priority");

    const clientOverride = e.transformRequest("gpt-6-astra", { model: "gpt-6-astra", input: "hi", service_tier: "fast" }, true, {});
    expect(clientOverride.service_tier).toBe("priority");
  });

  it("drops tiers the Codex backend rejects", () => {
    const e = new CodexExecutor();
    const body = e.transformRequest("gpt-6-astra", { model: "gpt-6-astra", input: "hi", service_tier: "flex" }, true, {});
    expect(body.service_tier).toBeUndefined();
  });

  it("does not send service_tier when the marker is absent", () => {
    const e = new CodexExecutor();
    const body = e.transformRequest("gpt-6-astra", { model: "gpt-6-astra", input: "hi" }, true, {});
    expect(body.service_tier).toBeUndefined();
  });
});
