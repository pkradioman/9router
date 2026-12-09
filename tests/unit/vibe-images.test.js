import { describe, it, expect } from "vitest";
import {
  collectImageBlocks,
  messageToBlock,
  conversationKey,
} from "../../open-sse/executors/vibe-cli.js";

const PNG_1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
const PNG_2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgABA==";

function userWithImage(url, text = "what is this?") {
  return {
    role: "user",
    content: [
      { type: "text", text },
      { type: "image_url", image_url: { url } },
    ],
  };
}

describe("vibe-cli image input", () => {
  it("turns an OpenAI image part into an ACP image block", () => {
    const [block] = collectImageBlocks([userWithImage(PNG_1)]);
    expect(block).toEqual({
      type: "image",
      data: "iVBORw0KGgoAAAANSUhEUg==",
      mimeType: "image/png",
    });
  });

  it("keeps a positional marker in the flattened text", () => {
    const block = messageToBlock(userWithImage(PNG_1));
    expect(block).toContain("[User]");
    expect(block).toMatch(/\[Image [0-9a-f]{12} attached\]/);
  });

  it("fails loudly on a remote image URL instead of dropping it", () => {
    expect(() => collectImageBlocks([userWithImage("https://example.com/a.png")]))
      .toThrow(/data URI/);
  });

  it("fails loudly on an unsupported image type", () => {
    const svg = "data:image/svg+xml;base64,PHN2Zy8+";
    expect(() => collectImageBlocks([userWithImage(svg)])).toThrow(/unsupported image type/);
  });

  it("keeps only the newest images past the harness cap", () => {
    const urls = Array.from({ length: 10 }, (_, i) =>
      `data:image/png;base64,iVBORw0KG${String(i).padStart(2, "0")}==`
    );
    const blocks = collectImageBlocks(urls.map((u) => userWithImage(u)));
    expect(blocks).toHaveLength(8);
    expect(blocks[7].data).toBe("iVBORw0KG09==");
  });

  it("separates conversations whose only difference is the image", () => {
    const a = [userWithImage(PNG_1)];
    const b = [userWithImage(PNG_2)];
    expect(conversationKey(a)).not.toBe(conversationKey(b));
    expect(conversationKey(a)).toBe(conversationKey([userWithImage(PNG_1)]));
  });
});
