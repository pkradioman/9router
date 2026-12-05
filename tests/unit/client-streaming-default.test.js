import { describe, it, expect } from "vitest";
import { resolveClientStreaming } from "open-sse/config/runtimeConfig.js";

const base = {
  bodyStream: undefined,
  sourceAlwaysStreams: false,
  providerRequiresStreaming: false,
  clientPrefersSSE: false,
  clientPrefersJson: false,
};

describe("resolveClientStreaming", () => {
  it("defaults to non-streaming when the stream field is omitted", () => {
    expect(resolveClientStreaming(base)).toBe(false);
  });

  it("honours an explicit stream:true", () => {
    expect(resolveClientStreaming({ ...base, bodyStream: true })).toBe(true);
  });

  it("honours an explicit stream:false even when Accept asks for SSE", () => {
    expect(
      resolveClientStreaming({ ...base, bodyStream: false, clientPrefersSSE: true })
    ).toBe(false);
  });

  it("streams when the source format always streams", () => {
    expect(
      resolveClientStreaming({ ...base, sourceAlwaysStreams: true, clientPrefersJson: true })
    ).toBe(true);
  });

  it("streams when the provider requires streaming", () => {
    expect(
      resolveClientStreaming({ ...base, providerRequiresStreaming: true, clientPrefersJson: true })
    ).toBe(true);
  });

  it("streams on Accept: text/event-stream with no body flag", () => {
    expect(resolveClientStreaming({ ...base, clientPrefersSSE: true })).toBe(true);
  });

  it("does not stream on Accept: application/json", () => {
    expect(resolveClientStreaming({ ...base, clientPrefersJson: true })).toBe(false);
  });

  it("prefers JSON when Accept lists both", () => {
    expect(
      resolveClientStreaming({ ...base, clientPrefersSSE: true, clientPrefersJson: true })
    ).toBe(false);
  });
});
