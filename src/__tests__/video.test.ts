import { type ChildProcess, execFileSync, type SpawnOptions, spawnSync } from "node:child_process";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { loadImage } from "@napi-rs/canvas";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isVideoFile, readVideo } from "../video.js";
import { findVideoExecutable, videoProcessEnv } from "../video-executable.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "ccr-video-test-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.doUnmock("node:child_process");
  await rm(dir, { recursive: true, force: true });
});

it.each(["cancel", "oversize"])("terminates a running decoder on %s", async (mode) => {
  vi.stubEnv("CCR_FFMPEG_PATH", process.execPath);
  vi.resetModules();
  let child: ChildProcess | undefined;
  vi.doMock("node:child_process", async (importOriginal) => {
    const original = await importOriginal<typeof import("node:child_process")>();
    return {
      ...original,
      spawn: (exe: string, args: string[], options: SpawnOptions) => {
        expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe("subfile,fd");
        expect(args[args.indexOf("-i") + 1]).toBe("subfile,,start,0,end,4,,:fd:");
        const emit = mode === "oversize" ? "process.stdout.write(Buffer.alloc(1024*1024+1));" : "";
        child = original.spawn(exe, ["-e", `${emit}setInterval(() => {}, 1000)`], options);
        return child;
      },
    };
  });
  const { readVideo: read } = await import("../video.js");
  const controller = new AbortController();
  const file = path.join(dir, "clip.mp4");
  await writeFile(file, "data");
  const result = expect(read(file, controller.signal)).rejects.toThrow(
    mode === "cancel" ? "cancelled" : /output limit/,
  );
  await vi.waitFor(() => expect(child?.pid).toBeGreaterThan(0));
  if (mode === "cancel") controller.abort(new Error("cancelled"));
  await result;
  expect(child?.killed).toBe(true);
});

it("recognizes local video extensions and refuses oversized, empty and cancelled reads", async () => {
  for (const ext of ["MP4", "mov", "M4V", "weBm", "mkv"])
    expect(isVideoFile(`clip.${ext}`)).toBe(true);
  expect(isVideoFile("playlist.m3u8")).toBe(false);
  const file = path.join(dir, "clip.mp4");
  await writeFile(file, "");
  await expect(readVideo(file)).rejects.toThrow(/nonempty regular file/);
  await truncate(file, 64 * 1024 * 1024 + 1);
  await expect(readVideo(file)).rejects.toThrow(/64 MiB/);
  await expect(readVideo(file, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow(
    "cancelled",
  );
  await expect(readVideo("//server/share/clip.mp4")).rejects.toThrow(/local/);
});

it("ignores PATH and later workspace overrides when the original executable setting was relative", async () => {
  vi.stubEnv("CCR_FFMPEG_PATH", "ffmpeg");
  vi.stubEnv("PATH", dir);
  vi.resetModules();
  const { findVideoExecutable: find } = await import("../video-executable.js");
  vi.stubEnv("CCR_FFMPEG_PATH", process.execPath);
  await expect(find()).rejects.toThrow(/absolute executable path in your shell/);
});

// Integration coverage when a supported local binary is installed; standard
// validation and dependency diagnostics above also run on machines without it.
const ffmpeg = await findVideoExecutable().catch(() => "");
const available =
  ffmpeg &&
  spawnSync(ffmpeg, ["-hide_banner", "-protocols"], {
    env: videoProcessEnv,
    cwd: path.dirname(ffmpeg),
    windowsHide: true,
    timeout: 3000,
    encoding: "utf8",
  })
    .stdout?.split(/\r?\n/)
    .some((line) => line.trim() === "fd");

it.skipIf(!available)(
  "decodes distinct, bounded JPEGs at labeled times and rejects a disguised playlist",
  async () => {
    const input = path.join(dir, "clip with spaces.mp4");
    const run = (args: string[]) =>
      execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", ...args], {
        env: videoProcessEnv,
        cwd: path.dirname(ffmpeg),
        windowsHide: true,
        timeout: 6000,
      });
    run([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=960x480:rate=4",
      "-t",
      "4",
      "-threads",
      "1",
      "-c:v",
      "mpeg4",
      input,
    ]);
    for (const ext of ["mp4", "mkv"]) {
      const file = ext === "mp4" ? input : path.join(dir, "clip.mkv");
      if (file !== input) run(["-i", input, "-c", "copy", file]);
      const result = await readVideo(file);
      expect(result.content).toContain("Container duration 4s");
      expect(result.content).toContain("Image 4 near 3s");
      expect(new Set(result.images.map((image) => image.source.data)).size).toBe(4);
      const image = await loadImage(Buffer.from(result.images[0].source.data ?? "", "base64"));
      expect([image.width, image.height]).toEqual([768, 384]);
    }
    await writeFile(
      path.join(dir, "playlist.mp4"),
      "ffconcat version 1.0\nfile 'clip with spaces.mp4'\n",
    );
    await expect(readVideo(path.join(dir, "playlist.mp4"))).rejects.toThrow(/could not decode/);
  },
  15_000,
);
