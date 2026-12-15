import { randomFillSync } from "node:crypto";
import { createCanvas, GifEncoder, loadImage } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";
import { MAX_IMAGE_INPUT_BYTES, prepareImageInput } from "../image-input.js";
import { MAX_IMAGE_BYTES } from "../tools/utils/file.js";

describe("image inputs", () => {
  it.each([
    "png",
    "jpeg",
    "gif",
    "webp",
  ] as const)("preserves valid %s bytes exactly", async (format) => {
    const canvas = createCanvas(48, 24);
    const data = await (format === "png"
      ? canvas.encode("png")
      : format === "gif"
        ? canvas.encode("gif")
        : canvas.encode(format));
    const block = await prepareImageInput(data, `image/${format}`);
    expect(block.source).toEqual({
      type: "base64",
      media_type: `image/${format}`,
      data: data.toString("base64"),
    });
  });

  it("fits an oversized PNG within the delivery limit and keeps transparent pixels", async () => {
    const canvas = createCanvas(1700, 1400);
    const context = canvas.getContext("2d");
    const pixels = context.createImageData(canvas.width, canvas.height);
    randomFillSync(pixels.data);
    context.putImageData(pixels, 0, 0);
    context.clearRect(0, 0, 128, 128);
    const input = await canvas.encode("png");
    expect(input.length).toBeGreaterThan(MAX_IMAGE_BYTES);
    const result = await prepareImageInput(input, "image/png");
    expect(result.source.media_type).toBe("image/png");
    const output = Buffer.from(result.source.data ?? "", "base64");
    expect(output.length).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    const image = await loadImage(output);
    expect(image.width).toBeLessThan(canvas.width);
    expect(image.width / image.height).toBeCloseTo(canvas.width / canvas.height, 2);
    const sample = createCanvas(1, 1).getContext("2d");
    sample.drawImage(image, 0, 0);
    expect(sample.getImageData(0, 0, 1, 1).data[3]).toBe(0);
  });

  it("rejects unsupported, truncated, and mislabeled files", async () => {
    const data = await createCanvas(8, 8).encode("png");
    await expect(prepareImageInput(Buffer.from("not an image"), "image/png")).rejects.toThrow(
      /unsupported/i,
    );
    await expect(prepareImageInput(data.subarray(0, 24), "image/png")).rejects.toThrow(
      /truncated/i,
    );
    await expect(prepareImageInput(data, "image/jpeg")).rejects.toThrow(
      /expected image\/jpeg, found image\/png/i,
    );
  });

  it("keeps inline animations intact and reports when an oversized one needs a frame selection", async () => {
    for (const width of [8, 9000]) {
      const encoder = new GifEncoder(width, 2);
      const frame = new Uint8Array(width * 2 * 4);
      encoder.addFrame(frame, width, 2);
      encoder.addFrame(frame.fill(255), width, 2);
      const gif = encoder.finish();
      const result = prepareImageInput(gif, "image/gif");
      if (width === 8) expect((await result).source.data).toBe(gif.toString("base64"));
      else await expect(result).rejects.toThrow(/animated image exceeds/i);
    }
  });

  it("enforces encoded and decoded limits before loading pixels", async () => {
    const data = await createCanvas(8, 8).encode("png");
    data.writeUInt32BE(10_000, 16);
    data.writeUInt32BE(10_000, 20);
    await expect(prepareImageInput(data, "image/png")).rejects.toThrow(/safe decoding limit/i);
    await expect(
      prepareImageInput(Buffer.alloc(MAX_IMAGE_INPUT_BYTES + 1), "image/png"),
    ).rejects.toThrow(/20 MiB/);
  });
});
