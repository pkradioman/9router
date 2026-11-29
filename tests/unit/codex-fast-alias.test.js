// The entry parser runs on the name the client sent, so a marker that only
// exists in an alias target ("fast-astra" → "cx/gpt-6-astra[fast]") used to be
// silently dropped: the request ran at normal speed with no error. Higher up,
// a composed target ("...[1m][fast]") had no registry entry, so the literal
// bracket string reached Codex and 400'd. Both are covered here at the level
// they actually failed — after alias resolution.

import { describe, it, expect } from "vitest";
import { getModelInfoCore } from "../../open-sse/services/model.js";
import { getModelUpstreamId, PROVIDER_MODELS } from "../../open-sse/config/providerModels.js";
import { stripServiceTierMarker } from "../../open-sse/utils/modelMarkers.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

const ALIASES = {
  "fast-astra": "cx/gpt-6-astra[fast]",
  "fast-astra-1m": "cx/gpt-6-astra[1m][fast]",
  "plain-astra": "cx/gpt-6-astra",
  "long-astra": "cx/gpt-6-astra[1m]",
};

// Mirrors handleSingleModelChat's alias re-parse (chat.js).
async function resolveLikeGateway(modelStr) {
  const info = await getModelInfoCore(modelStr, ALIASES);
  const marked = stripServiceTierMarker(info.model);
  if (marked.serviceTier) info.model = marked.model;
  return { provider: info.provider, model: info.model, serviceTier: marked.serviceTier };
}

describe("alias targets carrying [fast]", () => {
  it("gains the service tier instead of dropping it", async () => {
    const r = await resolveLikeGateway("fast-astra");
    expect(r.provider).toBe("codex");
    expect(r.model).toBe("gpt-6-astra");
    expect(r.serviceTier).toBe("fast");
  });

  it("sends a real model id upstream, not a bracket string", () => {
    expect(getModelUpstreamId("cx", "gpt-6-astra[fast]")).toBe("gpt-6-astra");
  });

  it("keeps the extended window for a composed alias target", async () => {
    const r = await resolveLikeGateway("fast-astra-1m");
    expect(r.model).toBe("gpt-6-astra[1m]");
    expect(r.serviceTier).toBe("fast");
    // The composed id resolves through its [1m] entry, so no literal brackets leave.
    expect(PROVIDER_MODELS["cx"].some((m) => m.id === r.model)).toBe(true);
    expect(getCapabilitiesForModel("codex", r.model).contextWindow).toBe(872000);
  });

  it("leaves a plain alias untouched", async () => {
    const r = await resolveLikeGateway("plain-astra");
    expect(r.model).toBe("gpt-6-astra");
    expect(r.serviceTier).toBeNull();
  });

  it("leaves an extended-context alias untouched", async () => {
    const r = await resolveLikeGateway("long-astra");
    expect(r.model).toBe("gpt-6-astra[1m]");
    expect(r.serviceTier).toBeNull();
    expect(getCapabilitiesForModel("codex", r.model).contextWindow).toBe(872000);
  });

  it("does not change a direct request that already parsed its markers", async () => {
    const r = await resolveLikeGateway("gpt-6-astra");
    expect(r.provider).toBe("codex");
    expect(r.model).toBe("gpt-6-astra");
    expect(r.serviceTier).toBeNull();
  });
});
