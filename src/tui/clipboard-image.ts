// ============================================================
// clipboard-image — read an image from the system clipboard (P0-5)
// ============================================================
// Terminals can't hand binary clipboard content to a CLI through stdin, so
// image paste (Ctrl+V) reads the SYSTEM clipboard via each platform's tool
// and returns the bytes as a base64 PNG. Returns null when the clipboard
// holds no image or the platform tool is unavailable — callers show a short
// note, never an error wall.
//
//   win32   PowerShell + WinForms Clipboard (STA), saved to a temp PNG
//   darwin  osascript «class PNGf» hex dump → PNG bytes
//   linux   xclip -selection clipboard -t image/png -o, then wl-paste
//
// stdout is captured as a BUFFER (encoding: "buffer") — decoding it as UTF-8
// first would mangle the PNG magic bytes (0x89 is an invalid UTF-8 start
// byte) before any latin1 round-trip could recover them.
// ============================================================

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_DECODE_EDGE,
  MAX_DECODE_PIXELS,
  MAX_IMAGE_INPUT_BYTES,
  prepareImageInput,
} from "../image-input.js";

export { MAX_IMAGE_BYTES } from "../tools/utils/file.js";

function runBuffer(
  cmd: string,
  args: string[],
  maxBuffer = MAX_IMAGE_INPUT_BYTES,
): Promise<{ code: number; stdout: Buffer }> {
  return new Promise((resolve, reject) => {
    try {
      execFile(
        cmd,
        args,
        {
          timeout: 5000,
          maxBuffer,
          windowsHide: true,
          encoding: "buffer", // binary-safe: no utf8 decode of image bytes
        },
        (error, stdout) => {
          if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            reject(new Error("Clipboard image exceeds the 20 MiB input limit."));
            return;
          }
          resolve({
            code: error ? Number(error.code) || 1 : 0,
            stdout,
          });
        },
      );
    } catch {
      resolve({ code: 1, stdout: Buffer.alloc(0) });
    }
  });
}

async function readWindows(): Promise<Buffer | null> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ccr-clip-"));
  const tmp = path.join(dir, "clipboard.png");
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    `$img = [System.Windows.Forms.Clipboard]::GetImage()`,
    `if ($img -and ($img.Width -gt ${MAX_DECODE_EDGE} -or $img.Height -gt ${MAX_DECODE_EDGE} -or ([long]$img.Width * $img.Height) -gt ${MAX_DECODE_PIXELS})) { exit 2 }`,
    `if ($img) { $img.Save('${tmp.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png); exit 0 }`,
    "exit 1",
  ].join("; ");
  const powershell =
    process.env.SystemRoot &&
    fs.existsSync(
      path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    )
      ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "powershell";
  try {
    const result = await runBuffer(powershell, [
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-Command",
      script,
    ]);
    if (result.code === 2)
      throw new Error("Clipboard image dimensions exceed the safe decoding limit.");
    if (result.code !== 0) return null;
    if ((await fs.promises.stat(tmp)).size > MAX_IMAGE_INPUT_BYTES)
      throw new Error("Clipboard image exceeds the 20 MiB input limit.");
    return await fs.promises.readFile(tmp);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function readDarwin(): Promise<Buffer | null> {
  // osascript prints the PNG as «data PNGf<hex...>» — parse the hex payload.
  const res = await runBuffer(
    "osascript",
    ["-e", "get the clipboard as «class PNGf»"],
    2 * MAX_IMAGE_INPUT_BYTES + 1024,
  );
  if (res.code !== 0) return null;
  const m = res.stdout.toString("utf8").match(/«data PNGf([0-9A-Fa-f\s]*)»/);
  if (!m?.[1]) return null;
  const hex = m[1].replace(/\s+/g, "");
  if (hex.length === 0) return null;
  return Buffer.from(hex, "hex");
}

async function readLinux(): Promise<Buffer | null> {
  // X11 (xclip) first, then Wayland (wl-paste). Each silently fails when the
  // other display server owns the session.
  const xclip = await runBuffer("xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]);
  if (xclip.code === 0 && xclip.stdout.length) return xclip.stdout;
  const wl = await runBuffer("wl-paste", ["-t", "image/png"]);
  if (wl.code === 0 && wl.stdout.length) return wl.stdout;
  return null;
}

/**
 * Read the clipboard image (as base64 PNG) or null. Never throws.
 */
export async function readClipboardImageBase64(
  onError?: (message: string) => void,
): Promise<string | null> {
  try {
    const data =
      process.platform === "win32"
        ? await readWindows()
        : process.platform === "darwin"
          ? await readDarwin()
          : await readLinux();
    if (data === null) return null;
    const image = await prepareImageInput(data, "image/png");
    return image.source.data ?? null;
  } catch (error) {
    onError?.(error instanceof Error ? error.message : String(error));
    return null;
  }
}
