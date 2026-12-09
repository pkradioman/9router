import { describe, it, expect, vi, afterEach } from "vitest";
import { startKeepalive, KEEPALIVE_DELTA } from "../../open-sse/executors/vibe-cli.js";
import { hasValuableContent } from "../../open-sse/utils/streamHelpers.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

// The passthrough normalizer forwards only chunks with "valuable" content, so a
// keepalive that normalizes to nothing never reaches the client. Regression
// guard: the frame shape must survive that filter.
function frame() {
  return { choices: [{ index: 0, delta: { ...KEEPALIVE_DELTA }, finish_reason: null }] };
}

describe("vibe stream keepalive", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps the client wire alive during a silent turn", () => {
    vi.useFakeTimers();
    let n = 0;
    const stop = startKeepalive(() => n++, 15_000);
    vi.advanceTimersByTime(14_999);
    expect(n).toBe(0);
    vi.advanceTimersByTime(1);
    expect(n).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(n).toBe(3);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(n).toBe(3);
  });

  it("emits a frame the passthrough normalizer forwards", () => {
    expect(hasValuableContent(frame(), FORMATS.OPENAI)).toBe("assistant");
  });

  it("carries no content and no usage", () => {
    const chunk = frame();
    expect(chunk.choices[0].delta.content).toBeUndefined();
    expect(chunk.usage).toBeUndefined();
    expect(chunk.choices[0].finish_reason).toBeNull();
  });
});
