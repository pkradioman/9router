import { describe, it, expect } from "vitest";
import { stripModelContextMarker, stripServiceTierMarker } from "../../open-sse/utils/modelMarkers.js";

describe("model markers compose ([1m] + [fast])", () => {
  it("strips a lone [fast]", () => {
    expect(stripModelContextMarker("gpt-6-astra[fast]")).toEqual({
      model: "gpt-6-astra",
      contextMarker: null,
      serviceTier: "fast",
    });
  });

  it("strips [1m][fast] in that order", () => {
    expect(stripModelContextMarker("cx/gpt-6-astra[1m][fast]")).toEqual({
      model: "cx/gpt-6-astra",
      contextMarker: "1m",
      serviceTier: "fast",
    });
  });

  it("strips [fast][1m] in the reverse order", () => {
    expect(stripModelContextMarker("cx/gpt-6-astra[fast][1m]")).toEqual({
      model: "cx/gpt-6-astra",
      contextMarker: "1m",
      serviceTier: "fast",
    });
  });

  it("is case insensitive for both markers", () => {
    expect(stripModelContextMarker("gpt-6-astra[FAST][1M]")).toEqual({
      model: "gpt-6-astra",
      contextMarker: "1m",
      serviceTier: "fast",
    });
  });

  it("still reports a lone [1m] as before", () => {
    expect(stripModelContextMarker("claude-opus-5[1m]")).toEqual({
      model: "claude-opus-5",
      contextMarker: "1m",
      serviceTier: null,
    });
  });

  it("leaves unknown trailing brackets in the name", () => {
    expect(stripModelContextMarker("gpt-6-astra[beta]")).toEqual({
      model: "gpt-6-astra[beta]",
      contextMarker: null,
      serviceTier: null,
    });
  });

  it("stops at the first unknown bracket after a known one", () => {
    expect(stripModelContextMarker("gpt-6-astra[fast][beta]")).toEqual({
      model: "gpt-6-astra[fast][beta]",
      contextMarker: null,
      serviceTier: null,
    });
  });

  it("never strips a marker inside the name", () => {
    expect(stripModelContextMarker("weird[fast]name").serviceTier).toBeNull();
  });

  it("tolerates a non-string model", () => {
    expect(stripModelContextMarker(undefined)).toEqual({ model: undefined, contextMarker: null, serviceTier: null });
  });
});

describe("stripServiceTierMarker (alias targets keep [1m])", () => {
  it("turns a lone [fast] into the tier and leaves a bare id", () => {
    expect(stripServiceTierMarker("gpt-6-astra[fast]")).toEqual({ model: "gpt-6-astra", serviceTier: "fast" });
  });

  it("keeps [1m] on the model when [fast] follows it", () => {
    expect(stripServiceTierMarker("gpt-6-astra[1m][fast]")).toEqual({ model: "gpt-6-astra[1m]", serviceTier: "fast" });
  });

  it("keeps [1m] whatever the marker order", () => {
    expect(stripServiceTierMarker("gpt-6-astra[fast][1m]")).toEqual({ model: "gpt-6-astra[1m]", serviceTier: "fast" });
  });

  it("is a no-op when there is no [fast]", () => {
    expect(stripServiceTierMarker("gpt-6-astra[1m]")).toEqual({ model: "gpt-6-astra[1m]", serviceTier: null });
    expect(stripServiceTierMarker("gpt-6-astra")).toEqual({ model: "gpt-6-astra", serviceTier: null });
  });

  it("leaves unknown markers untouched", () => {
    expect(stripServiceTierMarker("gpt-6-astra[beta]")).toEqual({ model: "gpt-6-astra[beta]", serviceTier: null });
  });

  it("drops only [fast] when an unknown marker sits before it", () => {
    expect(stripServiceTierMarker("gpt-6-astra[beta][fast]")).toEqual({ model: "gpt-6-astra[beta]", serviceTier: "fast" });
  });

  it("tolerates a non-string model", () => {
    expect(stripServiceTierMarker(undefined)).toEqual({ model: undefined, serviceTier: null });
  });
});
