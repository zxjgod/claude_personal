import { writeFileSync } from "node:fs";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { expect, it, vi } from "vitest";
import { readClipboardImageBase64 } from "../tui/clipboard-image.js";

const clipboard = vi.hoisted(() => ({ png: Buffer.alloc(0) as Buffer }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile(
    cmd: string,
    args: string[],
    _options: unknown,
    callback: (error: null, stdout: Buffer) => void,
  ) {
    if (cmd === "osascript") {
      callback(null, Buffer.from(`«data PNGf${clipboard.png.toString("hex")}»`));
    } else if (cmd === "xclip" || cmd === "wl-paste") {
      callback(null, clipboard.png);
    } else {
      const file = /\$img\.Save\('((?:''|[^'])+)'/.exec(args.at(-1) ?? "")?.[1];
      if (!file) throw new Error("Missing temporary clipboard file");
      writeFileSync(file.replace(/''/g, "'"), clipboard.png);
      callback(null, Buffer.alloc(0));
    }
  },
}));

it("delivers a wide clipboard screenshot as a resized PNG", async () => {
  clipboard.png = await createCanvas(9000, 90).encode("png");
  const onError = vi.fn();
  const base64 = await readClipboardImageBase64(onError);
  expect(onError).not.toHaveBeenCalled();
  const data = Buffer.from(base64 ?? "", "base64");
  expect(data.subarray(1, 4).toString()).toBe("PNG");
  const image = await loadImage(data);
  expect(image.width).toBe(2560);
  expect(image.height).toBe(26);
});

it("reports malformed clipboard images without inserting their bytes", async () => {
  clipboard.png = (await createCanvas(10, 10).encode("png")).subarray(0, 25);
  const onError = vi.fn();
  expect(await readClipboardImageBase64(onError)).toBeNull();
  expect(onError).toHaveBeenCalledWith(expect.stringMatching(/truncated/i));
});
