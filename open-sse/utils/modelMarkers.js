// Clients append bracketed markers to a model name to switch a capability on
// without changing which model is used:
//   `claude-opus-5[1m]`  — Claude Code's 1M-context beta
//   `cx/gpt-6-astra[fast]` — Codex Fast mode (upstream `service_tier: "priority"`)
// The markers are client-side annotations, never part of a model id: they match
// no combo, alias or `provider/model` pair, so a request that carries one dies
// at model resolution with "Invalid model format" unless it is stripped first.
//
// Markers compose in any order (`gpt-6-astra[1m][fast]`), so the parser drains
// trailing brackets one at a time instead of matching a single fixed suffix.

const MARKERS = {
  "1m": "context",
  "fast": "fast",
};

// Drains every known trailing marker. Unknown brackets stay in the name — they
// may be genuine parts of a model id, so only recognized markers are removed.
function drainMarkers(modelStr) {
  const found = [];
  let rest = modelStr;
  while (true) {
    const match = rest.match(/\[([^\][]+)\]\s*$/);
    if (!match) break;
    const key = match[1].trim().toLowerCase();
    if (!(key in MARKERS)) break;
    found.unshift(key);
    rest = rest.slice(0, match.index).trimEnd();
  }
  return { rest, markers: found };
}

// Returns { model, contextMarker, serviceTier } — markers are null when absent.
export function stripModelContextMarker(modelStr) {
  if (typeof modelStr !== "string") return { model: modelStr, contextMarker: null, serviceTier: null };
  const { rest, markers } = drainMarkers(modelStr.trim());
  if (markers.length === 0) return { model: modelStr, contextMarker: null, serviceTier: null };
  return {
    model: rest,
    contextMarker: markers.includes("1m") ? "1m" : null,
    serviceTier: markers.includes("fast") ? "fast" : null,
  };
}

// Remove only the "[fast]" marker and keep every other trailing marker in place:
// "gpt-6-astra[1m][fast]" → { model: "gpt-6-astra[1m]", serviceTier: "fast" }.
// Used when a marker arrives via an alias target: "[1m]" must survive because it
// selects its own registry entry (extended context), while "[fast]" becomes a
// request field instead of part of the model id.
export function stripServiceTierMarker(modelStr) {
  if (typeof modelStr !== "string") return { model: modelStr, serviceTier: null };
  let rest = modelStr.trim();
  const kept = [];
  let serviceTier = null;
  while (true) {
    const match = rest.match(/\[([^\][]+)\]\s*$/);
    if (!match) break;
    const key = match[1].trim().toLowerCase();
    if (key === "fast") serviceTier = "fast";
    else kept.unshift(match[0].trim());
    rest = rest.slice(0, match.index).trimEnd();
  }
  if (serviceTier === null) return { model: modelStr, serviceTier: null };
  return { model: rest + kept.join(""), serviceTier };
}
