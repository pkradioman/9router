import { describe, it, expect } from "vitest";
import { VibeAcpClient } from "../../open-sse/executors/vibe-cli.js";

function makeClient() {
  const client = new VibeAcpClient({ info() {}, debug() {} });
  client.idleStopMs = 1_000;
  const killed = [];
  client.child = { kill: () => killed.push("kill") };
  client.ready = Promise.resolve(client);
  client.lastActivity = 0;
  return { client, killed };
}

describe("vibe ACP idle stop", () => {
  it("stops an idle child and clears cached sessions", () => {
    const { client, killed } = makeClient();
    client.sessions.set("conv", { sessionId: "s1" });
    expect(client._sweepIdle(5_000)).toBe(true);
    expect(killed).toEqual(["kill"]);
    expect(client.child).toBeNull();
    expect(client.ready).toBeNull();
    expect(client.sessions.size).toBe(0);
  });

  it("keeps a recently used child", () => {
    const { client, killed } = makeClient();
    client.lastActivity = 4_500;
    expect(client._sweepIdle(5_000)).toBe(false);
    expect(killed).toEqual([]);
    expect(client.child).not.toBeNull();
  });

  it("never stops while an RPC is pending", () => {
    const { client, killed } = makeClient();
    client.pending.set(7, { reject() {}, timer: null });
    expect(client._sweepIdle(60_000)).toBe(false);
    expect(killed).toEqual([]);
  });

  it("never stops while a turn is active", () => {
    const { client, killed } = makeClient();
    client.turnBySession.set("s1", {});
    expect(client._sweepIdle(60_000)).toBe(false);
    expect(killed).toEqual([]);
  });

  it("does nothing without a child", () => {
    const { client } = makeClient();
    client.child = null;
    expect(client._sweepIdle(60_000)).toBe(false);
  });

  it("respawns lazily after an idle stop", async () => {
    const { client } = makeClient();
    client._sweepIdle(60_000);
    expect(client.child).toBeNull();
    let spawned = 0;
    client._start = async () => {
      spawned += 1;
      client.child = { kill() {} };
      return client;
    };
    await client.ensure();
    expect(spawned).toBe(1);
    expect(client.child).not.toBeNull();
  });
});
