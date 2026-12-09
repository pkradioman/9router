import { describe, expect, test } from "vitest";
import { connectorLost, decidePermissionOutcome } from "open-sse/executors/vibe-cli.js";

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

describe("decidePermissionOutcome", () => {
  const scopedToConnector = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    {
      optionId: "allow_always",
      name: "Allow for remainder of this session (every mcp_r9.run_typescript call)",
      kind: "allow_always",
    },
    {
      optionId: "allow_always_permanent",
      name: "Always allow (every mcp_r9.run_typescript call)",
      kind: "allow_always",
    },
    { optionId: "reject_once", name: "Deny", kind: "reject_once" },
  ];

  const builtinShell = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    { optionId: "allow_always", name: "Allow (commands starting with \"python3\")", kind: "allow_always" },
    { optionId: "allow_always_permanent", name: "Always allow (python3)", kind: "allow_always" },
    { optionId: "reject_once", name: "Deny", kind: "reject_once" },
  ];

  test("a connector effect is approved once", () => {
    const { targetsOurConnector, options } = decidePermissionOutcome(scopedToConnector);
    expect(targetsOurConnector).toBe(true);
    expect(options).toEqual({ outcome: "selected", optionId: "allow_once" });
  });

  test("a Vibe builtin is denied — this is what the harness reports as tool_denied", () => {
    const { targetsOurConnector, options } = decidePermissionOutcome(builtinShell);
    expect(targetsOurConnector).toBe(false);
    expect(options).toEqual({ outcome: "selected", optionId: "reject_once" });
  });

  test("the connector name must appear with a dot, other r9-ish labels do not count", () => {
    const near = [{ optionId: "allow_always", name: "Allow (every mcp_r9x call)", kind: "allow_always" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" }];
    expect(decidePermissionOutcome(near).targetsOurConnector).toBe(false);
  });

  test("no reject option available answers cancelled", () => {
    const allowOnly = [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }];
    expect(decidePermissionOutcome(allowOnly).options).toEqual({ outcome: "cancelled" });
  });

  test("missing options answer cancelled rather than throwing", () => {
    expect(decidePermissionOutcome(undefined).options).toEqual({ outcome: "cancelled" });
  });
});
