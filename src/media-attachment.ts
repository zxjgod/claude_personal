import { open } from "node:fs/promises";
import { extname } from "node:path";
import { MAX_IMAGE_INPUT_BYTES, prepareImageInput } from "./image-input.js";
import { supportsAudioInput, supportsImageInput } from "./multimodal.js";
import { MAX_PDF_BYTES, readPdf } from "./pdf.js";
import { imageMediaType } from "./tools/utils/file.js";
import type { AudioContent, ContentBlock, ModelConfig, ToolResult } from "./types.js";
import { isVideoFile, readVideo } from "./video.js";

export const MAX_AUDIO_BYTES = 5 * 1024 * 1024;

export function mediaTypeForFile(filePath: string): string | undefined {
  switch (extname(filePath).toLowerCase()) {
    case ".wav":
      return "audio/wav";
    case ".mp3":
      return "audio/mpeg";
    default:
      return isVideoFile(filePath) ? "video" : imageMediaType(filePath);
  }
}

function hasWaveSamples(data: Buffer): boolean {
  if (
    data.length < 44 ||
    data.toString("latin1", 0, 4) !== "RIFF" ||
    data.toString("latin1", 8, 12) !== "WAVE"
  )
    return false;
  const end = data.readUInt32LE(4) + 8;
  if (end > data.length) return false;
  let blockAlign = 0;
  for (let i = 12; i + 8 <= end; ) {
    const name = data.toString("latin1", i, i + 4);
    const size = data.readUInt32LE(i + 4);
    if (i + 8 + size > end) return false;
    if (name === "fmt " && size >= 16 && data.readUInt16LE(i + 10) && data.readUInt32LE(i + 12)) {
      blockAlign = data.readUInt16LE(i + 20);
    }
    if (name === "data") return blockAlign > 0 && size >= blockAlign;
    i += 8 + size + (size % 2);
  }
  return false;
}

function hasMp3Frame(data: Buffer): boolean {
  // ID3 tags can include artwork. Validate the following Layer III header too.
  let i = 0;
  if (data.toString("latin1", 0, 3) === "ID3") {
    if (data.length < 10) return false;
    for (const byte of data.subarray(6, 10)) {
      if (byte > 127) return false;
      i = i * 128 + byte;
    }
    i += 10 + (data[3] === 4 && data[5] & 16 ? 10 : 0);
  }
  return (
    i + 24 <= data.length &&
    data[i] === 255 &&
    (data[i + 1] & 0xe6) === 0xe2 &&
    (data[i + 1] & 0x18) !== 8 &&
    (data[i + 2] & 0x0c) !== 0x0c &&
    data[i + 2] >> 4 !== 15
  );
}

export function audioBlock(data: Buffer, mimeType: string): AudioContent {
  if (!data.length || data.length > MAX_AUDIO_BYTES)
    throw new Error("Expected a nonempty WAV or MP3 recording up to 5 MiB.");
  const type = mimeType === "audio/mp3" ? "audio/mpeg" : mimeType;
  if (
    !(type === "audio/wav" && hasWaveSamples(data)) &&
    !(type === "audio/mpeg" && hasMp3Frame(data))
  )
    throw new Error("Audio data does not match the declared WAV or MP3 format.");
  return {
    type: "audio",
    source: { type: "base64", media_type: type, data: data.toString("base64") },
  };
}

/** Call only after resolving the file against the caller's workspace policy. */
export async function readMediaFile(
  filePath: string,
  mediaType: string,
  config?: ModelConfig,
  signal?: AbortSignal,
  pages?: string,
): Promise<{ result: ToolResult; snapshot?: Buffer }> {
  signal?.throwIfAborted();
  const pdf = mediaType === "application/pdf";
  const audio = mediaType.startsWith("audio/");
  const vision = supportsImageInput(config);
  if (audio && !supportsAudioInput(config))
    throw new Error("This model does not accept audio. Use an audio-capable model for WAV or MP3.");
  if (!audio && !pdf && !vision)
    throw new Error(
      "This model is configured for text input only. Switch to a vision model to inspect this file.",
    );
  if (mediaType === "video") return { result: await readVideo(filePath, signal) };

  const max = pdf ? MAX_PDF_BYTES : audio ? MAX_AUDIO_BYTES : MAX_IMAGE_INPUT_BYTES;
  const file = await open(filePath, "r");
  let snapshot: Buffer;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size) throw new Error("Expected a nonempty media file.");
    if (stat.size > max)
      throw new Error(`${mediaType} too large to load (${stat.size} bytes, max ${max})`);
    // Bound the read even if a different process appends to the file.
    snapshot = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < snapshot.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(snapshot, offset, snapshot.length - offset, offset);
      if (!bytesRead) throw new Error("Media file changed while reading. Try again.");
      offset += bytesRead;
    }
  } finally {
    await file.close();
  }
  signal?.throwIfAborted();
  if (pdf)
    return { result: await readPdf(snapshot, { pages, renderImages: vision, signal }), snapshot };
  if (audio)
    return {
      result: { content: `[Loaded ${mediaType}]`, audio: [audioBlock(snapshot, mediaType)] },
      snapshot,
    };
  const image = await prepareImageInput(snapshot, mediaType);
  signal?.throwIfAborted();
  return { result: { content: `[Loaded ${image.source.media_type}]`, images: [image] }, snapshot };
}

/** Unrecognized files fall through to the caller's bounded text reader. */
export async function readMediaAttachment(
  filePath: string,
  config?: ModelConfig,
  signal?: AbortSignal,
): Promise<ContentBlock[] | undefined> {
  const type = mediaTypeForFile(filePath);
  if (!type) return undefined;
  const { result } = await readMediaFile(filePath, type, config, signal);
  return [
    { type: "text", text: result.content },
    ...(result.images ?? []),
    ...(result.audio ?? []),
  ];
}
