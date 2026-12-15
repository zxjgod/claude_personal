import { MAX_IMAGE_BYTES } from "./tools/utils/file.js";
import type { ImageContent } from "./types.js";

export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_DECODE_PIXELS = 32_000_000;
export const MAX_DECODE_EDGE = 32_768;
const MAX_INLINE_EDGE = 8_000;
const RESIZE_EDGE = 2_560;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

function invalidImage(): never {
  throw new Error("Invalid or truncated image data.");
}

function checkSize(width: number, height: number): void {
  if (!width || !height) invalidImage();
  if (Math.max(width, height) > MAX_DECODE_EDGE || width * height > MAX_DECODE_PIXELS)
    throw new Error(
      "Image dimensions exceed the safe decoding limit (32 megapixels, 32768 px per side).",
    );
}

function describeImage(data: Buffer) {
  const tag = (offset: number, length: number) => data.toString("latin1", offset, offset + length);
  if (data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (data.length < 33 || data.readUInt32BE(8) !== 13 || tag(12, 4) !== "IHDR") invalidImage();
    const width = data.readUInt32BE(16);
    const height = data.readUInt32BE(20);
    checkSize(width, height);
    let animated = false;
    for (let offset = 8; offset + 12 <= data.length; ) {
      const length = data.readUInt32BE(offset);
      const type = tag(offset + 4, 4);
      if (offset + length + 12 > data.length) invalidImage();
      if (type === "acTL") animated = true;
      if (type === "fcTL" && length === 26)
        checkSize(data.readUInt32BE(offset + 12), data.readUInt32BE(offset + 16));
      if (type === "IEND" && length === 0) return { mediaType: "image/png", animated };
      offset += length + 12;
    }
    invalidImage();
  }
  if (tag(0, 6) === "GIF87a" || tag(0, 6) === "GIF89a") {
    if (data.length < 13) invalidImage();
    checkSize(data.readUInt16LE(6), data.readUInt16LE(8));
    const tableBytes = (flags: number) => (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
    let offset = 13 + tableBytes(data.readUInt8(10));
    let frames = 0;
    while (offset < data.length) {
      const marker = data[offset++];
      if (marker === 0x3b && frames) return { mediaType: "image/gif", animated: frames > 1 };
      if (marker === 0x21) {
        offset++; // extension label, then length-prefixed data blocks
      } else if (marker === 0x2c && offset + 9 <= data.length) {
        checkSize(data.readUInt16LE(offset + 4), data.readUInt16LE(offset + 6));
        frames++;
        offset += 10 + tableBytes(data.readUInt8(offset + 8)); // descriptor, color table, LZW code size
      } else invalidImage();
      while (offset < data.length) {
        const length = data.readUInt8(offset++);
        if (!length) break;
        offset += length;
      }
    }
    invalidImage();
  }
  if (data[0] === 0xff && data[1] === 0xd8) {
    // SOF carries dimensions; skip APP/metadata segments without decoding pixels.
    let offset = 2;
    while (offset < data.length && data[offset] === 0xff) {
      while (data[offset] === 0xff) offset++;
      const marker = data[offset++];
      if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > data.length)
        break;
      if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const length = data.readUInt16BE(offset);
      if (length < 2 || offset + length > data.length) invalidImage();
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        if (length < 8 || data.indexOf(Buffer.from([0xff, 0xd9]), offset + length) < 0)
          invalidImage();
        checkSize(data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3));
        return { mediaType: "image/jpeg", animated: false };
      }
      offset += length;
    }
    invalidImage();
  }
  if (tag(0, 4) === "RIFF" && tag(8, 4) === "WEBP") {
    const end = 8 + data.readUInt32LE(4);
    if (end > data.length) invalidImage();
    let animated = false;
    let hasSize = false;
    for (let offset = 12; offset + 8 <= end; ) {
      const type = tag(offset, 4);
      const length = data.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (start + length > end) invalidImage();
      if (type === "VP8X" && length === 10) {
        checkSize(1 + data.readUIntLE(start + 4, 3), 1 + data.readUIntLE(start + 7, 3));
        animated = !!(data.readUInt8(start) & 2);
        hasSize = true;
      } else if (type === "ANMF" && length >= 16) {
        checkSize(1 + data.readUIntLE(start + 6, 3), 1 + data.readUIntLE(start + 9, 3));
        animated = true;
      } else if (type === "VP8 " && length >= 10 && tag(start + 3, 3) === "\x9d\x01\x2a") {
        checkSize(data.readUInt16LE(start + 6) & 0x3fff, data.readUInt16LE(start + 8) & 0x3fff);
        hasSize = true;
      } else if (type === "VP8L" && length >= 5 && data[start] === 0x2f) {
        const bits = data.readUInt32LE(start + 1);
        checkSize(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
        hasSize = true;
      }
      offset = start + length + (length % 2); // RIFF pads chunks to an even offset
    }
    if (!hasSize) invalidImage();
    return { mediaType: "image/webp", animated };
  }
  throw new Error("Unsupported image data. Expected PNG, JPEG, GIF, or WebP.");
}

function imageBlock(data: Buffer, mediaType: string): ImageContent {
  return {
    type: "image",
    source: { type: "base64", media_type: mediaType, data: data.toString("base64") },
  };
}

export async function prepareImageInput(buffer: Buffer, mediaType: string): Promise<ImageContent> {
  if (buffer.length > MAX_IMAGE_INPUT_BYTES)
    throw new Error("Image exceeds the 20 MiB input limit.");
  const info = describeImage(buffer);
  if (info.mediaType !== mediaType)
    throw new Error(`Image format mismatch: expected ${mediaType}, found ${info.mediaType}.`);

  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(buffer).catch(invalidImage);
  checkSize(image.width, image.height);
  const edge = Math.max(image.width, image.height);
  if (buffer.length <= MAX_IMAGE_BYTES && edge <= MAX_INLINE_EDGE)
    return imageBlock(buffer, mediaType);
  if (info.animated)
    throw new Error(
      "Animated image exceeds the inline limit. Export a frame or a smaller animation.",
    );

  const format = mediaType === "image/jpeg" ? "jpeg" : "png";
  let scale = Math.min(1, RESIZE_EDGE / edge);
  while (true) {
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const canvas = createCanvas(width, height);
    const context = canvas.getContext("2d");
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, width, height);
    const output = format === "png" ? await canvas.encode("png") : await canvas.encode("jpeg", 90);
    if (output.length <= MAX_IMAGE_BYTES) return imageBlock(output, `image/${format}`);
    scale *= 0.9 * Math.sqrt(MAX_IMAGE_BYTES / output.length);
  }
}
