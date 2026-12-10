import { describe, expect, test } from "vitest";
import { connectorBypassed, connectorLost } from "open-sse/executors/vibe-cli.js";

// Exhaustive, not sampled: the decision domain is finite, so every point in it
// is checked against a specification written independently from the code.
//
// Spec (from the documented contract):
//   The client offered tools and the client forbids calls (tool_choice "none")
//   never counts as a failure. Otherwise:
//   - LOST: the model tried something (a builtin or a permission request) and
//     the connector was never initialized this attempt.
//   - BYPASSED: the model tried a builtin and no client call was delivered,
//     regardless of whether the connector had been initialized (the harness
//     dials eagerly, so initialization proves nothing).
const HAS_TOOLS = [true, false];
const TOOL_CHOICE = [undefined, null, "none", "auto", "required"];
const FLAG = [true, false];

const specLost = ({ hasTools, toolChoice, initSeen, foreignAttempt }) =>
  hasTools && toolChoice !== "none" && !initSeen && foreignAttempt;
const specBypassed = ({ hasTools, toolChoice, foreignAttempt, toolEmitted }) =>
  hasTools && toolChoice !== "none" && foreignAttempt && !toolEmitted;

function* lostDomain() {
  for (const hasTools of HAS_TOOLS)
    for (const toolChoice of TOOL_CHOICE)
      for (const initSeen of FLAG)
        for (const foreignAttempt of FLAG) yield { hasTools, toolChoice, initSeen, foreignAttempt };
}
function* bypassDomain() {
  for (const hasTools of HAS_TOOLS)
    for (const toolChoice of TOOL_CHOICE)
      for (const foreignAttempt of FLAG)
        for (const toolEmitted of FLAG) yield { hasTools, toolChoice, foreignAttempt, toolEmitted };
}

describe("connectorLost — exhaustive domain (40 points)", () => {
  test("matches the spec at every point", () => {
    let n = 0;
    for (const point of lostDomain()) {
      expect.soft(connectorLost(point), JSON.stringify(point)).toBe(specLost(point));
      n += 1;
    }
    expect(n).toBe(40);
  });
});

describe("connectorBypassed — exhaustive domain (40 points)", () => {
  test("matches the spec at every point", () => {
    let n = 0;
    for (const point of bypassDomain()) {
      expect.soft(connectorBypassed(point), JSON.stringify(point)).toBe(specBypassed(point));
      n += 1;
    }
    expect(n).toBe(40);
  });
});

describe("precedence", () => {
  // The loop checks LOST first (`!lost && connectorBypassed`). The point where
  // both hold is a no-init builtin attempt; it must be classified as LOST so
  // the error message names the real cause (connector never registered).
  test("a no-init builtin attempt satisfies both predicates, and the loop prefers lost", () => {
    const point = { hasTools: true, toolChoice: "auto", initSeen: false, foreignAttempt: true, toolEmitted: false };
    expect(connectorLost(point)).toBe(true);
    expect(connectorBypassed(point)).toBe(true);
    const outcome = connectorLost(point) ? "lost" : connectorBypassed(point) ? "bypassed" : "deliver";
    expect(outcome).toBe("lost");
  });
});
