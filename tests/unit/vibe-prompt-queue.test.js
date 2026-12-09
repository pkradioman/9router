import { describe, it, expect } from "vitest";
import { VibeAcpClient } from "open-sse/executors/vibe-cli.js";

// A tool-call turn finishes while its own prompt RPC is still unwinding from
// the cancel. The next turn must wait for that RPC or the harness rejects the
// prompt as busy, which drops the client's tool connector for the retry.
describe("VibeAcpClient.prompt serialization", () => {
  it("does not send the next prompt until the previous one settles", async () => {
    const client = new VibeAcpClient();
    const sent = [];
    let releaseFirst;
    client._rpc = (_method, params) => {
      sent.push(params.prompt[0].text);
      if (sent.length === 1) return new Promise((resolve) => { releaseFirst = resolve; });
      return Promise.resolve({});
    };

    const first = client.prompt("s1", "one", {});
    const second = client.prompt("s1", "two", {});

    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual(["one"]);

    releaseFirst({});
    await first;
    await second;
    expect(sent).toEqual(["one", "two"]);
  });

  it("queues turns across sessions too (one child cross-feeds concurrent prompts)", async () => {
    const client = new VibeAcpClient();
    const sent = [];
    let releaseFirst;
    client._rpc = (_method, params) => {
      sent.push(params.sessionId);
      if (sent.length === 1) return new Promise((resolve) => { releaseFirst = resolve; });
      return Promise.resolve({});
    };

    const a = client.prompt("s1", "one", {});
    const b = client.prompt("s2", "two", {});
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual(["s1"]);

    releaseFirst({});
    await a;
    await b;
    expect(sent).toEqual(["s1", "s2"]);
  });
});
