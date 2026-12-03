import { randomBytes } from "node:crypto";
import { encodePngRgba, getImageMetadata } from "openclaw/plugin-sdk/media-runtime";
import { describe, expect, it } from "vitest";
import { CODEX_TOOL_IMAGE_MAX_BYTES, compactToolResultImages } from "./dynamic-tool-content.js";

const screenshot = (width: number, height: number) =>
  encodePngRgba(randomBytes(width * height * 4), width, height).toString("base64");

describe("compactToolResultImages", () => {
  it("re-encodes an oversized screenshot as a smaller JPEG of the same size in pixels", async () => {
    const data = screenshot(1200, 750);
    expect(Buffer.from(data, "base64").byteLength).toBeGreaterThan(CODEX_TOOL_IMAGE_MAX_BYTES);
    const text = { type: "text" as const, text: "the screen" };
    const result = await compactToolResultImages({
      content: [text, { type: "image", data, mimeType: "image/png" }],
      details: { file: "/tmp/screenshot.png" },
    });

    const [first, image] = result.content;
    expect(first).toBe(text);
    expect(result.details).toEqual({ file: "/tmp/screenshot.png" });
    if (image?.type !== "image") {
      throw new Error("the image block is gone");
    }
    expect(image.mimeType).toBe("image/jpeg");
    const bytes = Buffer.from(image.data, "base64");
    expect(bytes.byteLength).toBeLessThan(Buffer.from(data, "base64").byteLength);
    expect(await getImageMetadata(bytes)).toMatchObject({ width: 1200, height: 750 });
  });

  it("keeps a result whose images fit the budget as it is", async () => {
    const result = {
      content: [{ type: "image" as const, data: screenshot(16, 16), mimeType: "image/png" }],
      details: undefined,
    };
    expect(await compactToolResultImages(result)).toBe(result);
  });

  it("passes bytes it cannot decode through unchanged", async () => {
    const data = Buffer.alloc(CODEX_TOOL_IMAGE_MAX_BYTES + 1024, 7).toString("base64");
    const result = await compactToolResultImages({
      content: [{ type: "image", data, mimeType: "image/png" }],
      details: undefined,
    });
    expect(result.content).toEqual([{ type: "image", data, mimeType: "image/png" }]);
  });
});
