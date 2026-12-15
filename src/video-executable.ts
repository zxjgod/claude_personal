import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";

// cli-env imports this module before workspace .env files are loaded.
const configured = process.env.CCR_FFMPEG_PATH;
const programFiles = process.env.ProgramFiles;
const localAppData = process.env.LOCALAPPDATA;
const systemRoot = process.env.SystemRoot;
const userBin = path.join(homedir(), ".local", "bin");

export const videoProcessEnv: NodeJS.ProcessEnv = {
  LANG: "C",
  LC_ALL: "C",
  ...(process.platform === "win32" && systemRoot ? { SystemRoot: systemRoot } : {}),
};

export async function findVideoExecutable(): Promise<string> {
  const windows = process.platform === "win32";
  const name = windows ? "ffmpeg.exe" : "ffmpeg";
  const candidates = configured
    ? [configured]
    : [
        ...(windows
          ? programFiles
            ? [path.join(programFiles, "ffmpeg", "bin", name)]
            : []
          : ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]),
        ...(windows && localAppData
          ? [path.join(localAppData, "claude-code-replica", "bin", name)]
          : []),
        path.join(userBin, name),
      ];
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate) || (windows && !/^[A-Za-z]:[\\/]/.test(candidate))) continue;
    try {
      const exe = await realpath(candidate);
      if (windows && (!/^[A-Za-z]:[\\/]/.test(exe) || path.extname(exe).toLowerCase() !== ".exe"))
        continue;
      if (!(await stat(exe)).isFile()) continue;
      await access(exe, constants.X_OK);
      return exe;
    } catch {
      // Move on to another fixed install location. Never search the project or PATH.
    }
  }
  throw new Error(
    "Video frames require local FFmpeg 6.1 or newer with fd protocol support. Install FFmpeg and set CCR_FFMPEG_PATH to its absolute executable path in your shell before starting the CLI.",
  );
}
