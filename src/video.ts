import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "./types.js";
import { findVideoExecutable, videoProcessEnv } from "./video-executable.js";

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_FRAMES = 4;
const MAX_TIME_MS = 20_000;

const formats = new Map([
  [".mp4", "mov"],
  [".mov", "mov"],
  [".m4v", "mov"],
  [".webm", "matroska"],
  [".mkv", "matroska"],
]);

export function isVideoFile(filePath: string): boolean {
  return formats.has(path.extname(filePath).toLowerCase());
}

function decodeFrame(
  executable: string,
  fd: number,
  size: number,
  format: string,
  seconds: number,
  signal: AbortSignal,
): Promise<{ jpeg: Buffer; duration: number }> {
  signal.throwIfAborted();
  // The only input is a bounded, seekable descriptor. Even a nested reference
  // in a container cannot open a filename, playlist, URL, or another descriptor.
  const args = [
    "-nostdin",
    "-hide_banner",
    "-nostats",
    "-max_alloc",
    "67108864",
    "-threads",
    "1",
    "-filter_threads",
    "1",
    "-max_pixels",
    "12582912",
    "-protocol_whitelist",
    "subfile,fd",
    "-probesize",
    "4194304",
    "-analyzeduration",
    "2000000",
    "-max_streams",
    "32",
    "-f",
    format,
    ...(format === "mov" ? ["-enable_drefs", "0"] : []),
    "-ss",
    String(seconds),
    "-i",
    `subfile,,start,0,end,${size},,:fd:`,
    "-map",
    "0:V:0",
    "-an",
    "-sn",
    "-dn",
    "-frames:v",
    "1",
    "-vf",
    "scale=w='min(768,iw)':h='min(768,ih)':force_original_aspect_ratio=decrease",
    "-c:v",
    "mjpeg",
    "-threads",
    "1",
    "-q:v",
    "5",
    "-f",
    "image2pipe",
    "pipe:1",
  ];
  const child = spawn(executable, args, {
    cwd: path.dirname(executable),
    env: videoProcessEnv,
    stdio: [fd, "pipe", "pipe"],
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const diagnostics: Buffer[] = [];
    let outputBytes = 0;
    let logBytes = 0;
    const stop = () => child.kill("SIGKILL");
    signal.addEventListener("abort", stop, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_FRAME_BYTES) stop();
      else chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      logBytes += chunk.length;
      if (logBytes > 64 * 1024) stop();
      else diagnostics.push(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return reject(signal.reason);
      if (outputBytes > MAX_FRAME_BYTES || logBytes > 64 * 1024)
        return reject(new Error("Video decoding exceeded its output limit."));
      const log = Buffer.concat(diagnostics).toString();
      if (code !== 0) {
        if (/Protocol not found|Unknown protocol/i.test(log))
          return reject(
            new Error(
              "Install FFmpeg 6.1 or newer with fd and subfile protocol support to read videos.",
            ),
          );
        return reject(
          new Error(
            "FFmpeg could not decode a visual stream within the video limits. Check the container, codec and frame dimensions.",
          ),
        );
      }
      const match = /^ {2}Duration: (\d+):(\d\d):(\d\d\.\d+),/m.exec(log);
      const duration = match
        ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
        : 0;
      resolve({ jpeg: Buffer.concat(chunks), duration });
    });
    if (signal.aborted) stop();
  });
}

export async function readVideo(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ content: string; images: ImageContent[] }> {
  const timeout = AbortSignal.timeout(MAX_TIME_MS);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  deadline.throwIfAborted();
  const format = formats.get(path.extname(filePath).toLowerCase());
  if (!format || /^[\\/]{2}/.test(filePath))
    throw new Error("Choose a local MP4, MOV, M4V, WebM or MKV video file.");

  const images: ImageContent[] = [];
  const labels: string[] = [];
  let executable: string | undefined;
  let identity: string | undefined;
  let duration = 0;
  let count = 1;
  for (let i = 0; i < count; i++) {
    deadline.throwIfAborted();
    // Each child needs a new descriptor starting at offset zero. Check that
    // every sampling pass still refers to the same unchanged regular file.
    const file = await open(
      filePath,
      constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const info = await file.stat({ bigint: true });
      if (!info.isFile() || info.size <= 0n || info.size > BigInt(MAX_BYTES))
        throw new Error("Video input must be a nonempty regular file of at most 64 MiB.");
      const current = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      if (identity !== undefined && identity !== current)
        throw new Error("Video changed during sampling; retry the read.");
      identity = current;
      executable ??= await findVideoExecutable();
      const time = Number(((duration * i) / count).toFixed(3));
      const frame = await decodeFrame(
        executable,
        file.fd,
        Number(info.size),
        format,
        time,
        deadline,
      );
      if (i === 0) {
        duration = frame.duration;
        count = Math.min(MAX_FRAMES, Math.max(1, Math.ceil(duration)));
      }
      if (!frame.jpeg.length) continue;
      if (
        frame.jpeg.length < 4 ||
        frame.jpeg.readUInt16BE(0) !== 0xffd8 ||
        frame.jpeg.readUInt16BE(frame.jpeg.length - 2) !== 0xffd9
      )
        throw new Error("FFmpeg returned an incomplete JPEG frame.");
      images.push({
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: frame.jpeg.toString("base64") },
      });
      labels.push(`Image ${images.length} near ${time}s`);
    } finally {
      await file.close();
    }
  }
  if (!images.length) throw new Error("No video frames could be sampled.");
  return {
    content: `[Video visual samples in playback order. ${duration ? `Container duration ${duration}s.` : "Duration unavailable; sampled the start."} Audio was not transcribed.]\n${labels.join("\n")}`,
    images,
  };
}
