import { describe, expect, test } from "vitest";
import { connectorLost } from "open-sse/executors/vibe-cli.js";

describe("connectorLost", () => {
  test("tools offered but the harness never connected them", () => {
    expect(connectorLost({ hasTools: true, toolChoice: undefined, initSeen: false })).toBe(true);
  });

  test("the harness connected the connector", () => {
    expect(connectorLost({ hasTools: true, toolChoice: "auto", initSeen: true })).toBe(false);
  });

  test("no tools were offered", () => {
    expect(connectorLost({ hasTools: false, toolChoice: undefined, initSeen: false })).toBe(false);
  });

  test("tool_choice none forbids calls, so silence proves nothing", () => {
    expect(connectorLost({ hasTools: true, toolChoice: "none", initSeen: false })).toBe(false);
  });
});
