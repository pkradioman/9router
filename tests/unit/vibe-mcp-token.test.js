import { describe, it, expect } from "vitest";
import { bindTurnToken } from "open-sse/executors/vibe-cli.js";

// The harness keeps the MCP URL (and its token) of the session's first turn for
// the session's whole life, so a continuation must route that token to the
// current turn. Registering only the per-request token 404s every later call.
describe("bindTurnToken", () => {
  it("rebinds the session's original token and drops the unused per-request token", () => {
    const turns = new Map();
    const first = { id: "turn-1" };
    const second = { id: "turn-2" };
    turns.set("tok-1", first);

    const active = bindTurnToken(turns, { newToken: "tok-2", sessionToken: "tok-1", turn: second });

    expect(active).toBe("tok-1");
    expect(turns.get("tok-1")).toBe(second);
    expect(turns.has("tok-2")).toBe(false);
  });

  it("keeps the per-request token for a fresh session", () => {
    const turns = new Map();
    const turn = { id: "turn-1" };

    const active = bindTurnToken(turns, { newToken: "tok-1", sessionToken: null, turn });

    expect(active).toBe("tok-1");
    expect(turns.get("tok-1")).toBe(turn);
  });

  it("keeps the per-request token when the session was opened without tools", () => {
    const turns = new Map();
    const turn = { id: "turn-1" };

    const active = bindTurnToken(turns, { newToken: "tok-1", sessionToken: undefined, turn });

    expect(active).toBe("tok-1");
    expect(turns.get("tok-1")).toBe(turn);
  });

  it("replaces a stale binding of the same session token", () => {
    const turns = new Map();
    turns.set("tok-1", { id: "turn-1" });
    const turn = { id: "turn-2" };

    bindTurnToken(turns, { newToken: "tok-2", sessionToken: "tok-1", turn });

    expect(turns.get("tok-1")).toBe(turn);
  });
});
