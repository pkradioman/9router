import { describe, expect, test } from "vitest";
import { connectorBypassed, connectorLost, decidePermissionOutcome, makeIdleStub } from "open-sse/executors/vibe-cli.js";
import { handleMcpRequest } from "open-sse/executors/vibe-cli.js";

describe("connectorLost", () => {
  test("model ran a Vibe builtin and never touched the connector", () => {
    expect(connectorLost({ hasTools: true, toolChoice: undefined, initSeen: false, foreignAttempt: true })).toBe(true);
  });

  test("the harness connected the connector", () => {
    expect(connectorLost({ hasTools: true, toolChoice: "auto", initSeen: true, foreignAttempt: false })).toBe(false);
  });

  test("a provided connector call is proof even if a builtin was also attempted", () => {
    expect(connectorLost({ hasTools: true, toolChoice: "auto", initSeen: true, foreignAttempt: true })).toBe(false);
  });

  test("no tools were offered", () => {
    expect(connectorLost({ hasTools: false, toolChoice: undefined, initSeen: false, foreignAttempt: true })).toBe(false);
  });

  // The harness connects the MCP server only when a turn needs it (probe 8:
  // a fresh plain-text turn connected 1/3 and still answered correctly), so
  // silence alone — no initialize, no builtin — proves nothing.
  test("a text-only turn makes no MCP contact and is not connector loss", () => {
    expect(connectorLost({ hasTools: true, toolChoice: undefined, initSeen: false, foreignAttempt: false })).toBe(false);
  });

  test("tool_choice none forbids calls, so a refusal there proves nothing either", () => {
    expect(connectorLost({ hasTools: true, toolChoice: "none", initSeen: false, foreignAttempt: true })).toBe(false);
  });
});

describe("connectorBypassed", () => {
  // Live case (opencode 2.5.1 TUI, session ses_d9fabcc5…): the harness had
  // dialed the connector, but every `bash` went to Vibe's builtin, was denied
  // with tool_denied, and the "access blocked" answer was relayed as success.
  test("the connector was registered but the model only ran builtins", () => {
    expect(connectorBypassed({ hasTools: true, toolChoice: undefined, foreignAttempt: true, toolEmitted: false })).toBe(true);
  });

  test("a delivered client call makes the turn valid even with a builtin attempt", () => {
    expect(connectorBypassed({ hasTools: true, toolChoice: "auto", foreignAttempt: true, toolEmitted: true })).toBe(false);
  });

  test("a text-only turn proves nothing either way", () => {
    expect(connectorBypassed({ hasTools: true, toolChoice: undefined, foreignAttempt: false, toolEmitted: false })).toBe(false);
  });

  test("no tools were offered", () => {
    expect(connectorBypassed({ hasTools: false, toolChoice: undefined, foreignAttempt: true, toolEmitted: false })).toBe(false);
  });

  test("tool_choice none forbids calls", () => {
    expect(connectorBypassed({ hasTools: true, toolChoice: "none", foreignAttempt: true, toolEmitted: false })).toBe(false);
  });
});

describe("makeIdleStub", () => {
  const turn = { id: "abc123", tools: [{ name: "write" }], capture: () => { throw new Error("must not capture"); } };

  test("keeps the session's tools advertised after the turn ends", () => {
    const stub = makeIdleStub(turn);
    expect(stub.idle).toBe(true);
    expect(stub.tools).toBe(turn.tools);
    expect(stub.mcpInitSeen).toBe(true);
  });

  test("delivers nothing: no turn is waiting for a call", () => {
    expect(() => makeIdleStub(turn).capture({ name: "write", args: {} })).not.toThrow();
  });

  test("refuses effects that arrive after the turn ended", () => {
    expect(makeIdleStub(turn).decidePermission()).toEqual({ outcome: "cancelled" });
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

describe("tools/call ack", () => {
  const callMsg = { id: 7, method: "tools/call", params: { name: "write", arguments: { path: "a.txt" } } };
  const run = (turn) => {
    let body = "";
    const res = {
      writeHead: () => {},
      end: (s) => { body = s; },
    };
    handleMcpRequest(turn, callMsg, res);
    return JSON.parse(body).result;
  };
  const liveTurn = () => {
    const seen = [];
    return { id: "t1", tools: [], capture: (c) => seen.push(c), onMcpInit: () => {}, seen };
  };

  // A live opencode run wrote the old prose ack into the target file, because
  // the model treats the tool result as text to copy. The ack must be an
  // envelope that says the real result is still coming.
  test("a delivered call acks with a machine envelope, not prose", () => {
    const turn = liveTurn();
    const result = run(turn);
    const text = result.content[0].text;
    expect(result.isError).toBe(false);
    expect(JSON.parse(text).delivered).toBe(true);
    expect(text).toMatch(/do not write this object/);
    expect(turn.seen).toEqual([{ name: "write", args: { path: "a.txt" } }]);
  });

  test("an idle session delivers nothing and says so", () => {
    const turn = { ...makeIdleStub(liveTurn()), mcpInitSeen: true };
    const result = run(turn);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).delivered).toBe(false);
  });
});
