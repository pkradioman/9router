// Fast mode bills at "increased usage" but the upstream usage payload does not
// report the markup, so a priority-tier request must be scaled locally or its
// cost is understated in every aggregate (usageHistory, usageDaily, dashboards).

import { describe, it, expect } from "vitest";
import {
  applyServiceTierToPrice,
  serviceTierMultiplier,
  calculateCostBreakdown,
  getPricingForModel,
} from "../../open-sse/providers/pricing.js";

const TOKENS = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 };

describe("service tier multiplier", () => {
  it("maps priority to 1.5 and leaves other tiers neutral", () => {
    expect(serviceTierMultiplier("priority")).toBe(1.5);
    expect(serviceTierMultiplier("PRIORITY")).toBe(1.5);
    expect(serviceTierMultiplier(undefined)).toBe(1);
    expect(serviceTierMultiplier(null)).toBe(1);
    expect(serviceTierMultiplier("default")).toBe(1);
    expect(serviceTierMultiplier("flex")).toBe(1);
  });

  it("scales every rate, not just input/output", () => {
    const scaled = applyServiceTierToPrice({ input: 2, output: 10, cached: 0.2, cache_creation: 2.5 }, "priority");
    expect(scaled.input).toBeCloseTo(3);
    expect(scaled.output).toBeCloseTo(15);
    expect(scaled.cached).toBeCloseTo(0.3);
    expect(scaled.cache_creation).toBeCloseTo(3.75);
  });

  it("does not mutate the source pricing object", () => {
    const base = { input: 2, output: 10 };
    applyServiceTierToPrice(base, "priority");
    expect(base.input).toBe(2);
    expect(base.output).toBe(10);
  });

  it("returns the same object for a neutral tier", () => {
    const base = { input: 2, output: 10 };
    expect(applyServiceTierToPrice(base, null)).toBe(base);
    expect(applyServiceTierToPrice(base, "default")).toBe(base);
  });

  it("scales a real codex model end to end", () => {
    const pricing = getPricingForModel("codex", "gpt-6-astra");
    expect(pricing).toBeTruthy();
    const normal = calculateCostBreakdown(TOKENS, pricing).total;
    const fast = calculateCostBreakdown(TOKENS, applyServiceTierToPrice(pricing, "priority")).total;
    expect(fast).toBeCloseTo(normal * 1.5, 6);
    expect(fast).toBeGreaterThan(normal);
  });

  it("leaves the cost untouched when no tier was used", () => {
    const pricing = getPricingForModel("codex", "gpt-6-astra");
    const normal = calculateCostBreakdown(TOKENS, pricing).total;
    const same = calculateCostBreakdown(TOKENS, applyServiceTierToPrice(pricing, null)).total;
    expect(same).toBe(normal);
  });
});
