import * as fs from "node:fs";
import { readFileVersion } from "../../read-tracker.js";
import { resolveAllowedWorkspaceFile } from "./path.js";

export interface RipgrepMatch {
  filePath: string;
  line: number;
  lineStart: number;
  byteOffset: number;
  match: string;
  version: string;
}

export function grepPosition(
  filePath: string,
  line: number,
  column: number,
  match: string,
): string {
  return JSON.stringify({ file_path: filePath, line, column, match });
}

/** ripgrep emits a NUL after the filename, followed by line, byte column and byte offset. */
export function* parseRipgrepPositions(
  stdout: string,
  versions: Map<string, string>,
): Generator<RipgrepMatch> {
  for (let start = 0; start < stdout.length; ) {
    const separator = stdout.indexOf("\0", start);
    if (separator < 0) break;
    const end = stdout.indexOf("\n", separator + 1);
    if (end < 0) throw new Error("Incomplete match coordinates from ripgrep.");
    let filePath = stdout.slice(start, separator);
    start = end + 1;
    // A binary-file notice can precede the next NUL-terminated filename.
    let version = versions.get(filePath);
    while (version === undefined) {
      const newline = filePath.indexOf("\n");
      if (newline < 0) throw new Error("Unrecognized path in ripgrep match coordinates.");
      filePath = filePath.slice(newline + 1);
      version = versions.get(filePath);
    }

    const recordEnd = stdout[end - 1] === "\r" ? end - 1 : end;
    const fields = /^(\d+):(\d+):(\d+):(.*)$/s.exec(stdout.slice(separator + 1, recordEnd));
    if (!fields) throw new Error("Invalid match coordinates from ripgrep.");
    const line = Number(fields[1]);
    const byteColumn = Number(fields[2]);
    const byteOffset = Number(fields[3]);
    const lineStart = byteOffset - (byteColumn - 1);
    if (line < 1 || byteColumn < 1 || lineStart < 0)
      throw new Error("Invalid match coordinates from ripgrep.");
    yield {
      filePath,
      line,
      lineStart,
      byteOffset,
      match: fields[4],
      version,
    };
  }
}

/** Convert only the returned window to one-based UTF-16 columns, without keeping long lines in memory. */
export async function formatRipgrepPositions(
  matches: RipgrepMatch[],
  workspaceRoot: string,
  allowedDirectories: string[],
  signal?: AbortSignal,
): Promise<string[]> {
  const rows: string[] = [];
  const buffer = Buffer.alloc(64 * 1024);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (let i = 0; i < matches.length; ) {
    const { filePath, version } = matches[i];
    const resolution = resolveAllowedWorkspaceFile(filePath, workspaceRoot, allowedDirectories);
    if (!resolution.ok) throw new Error(resolution.error);
    const changed = `File changed during the search: ${filePath}. Search again.`;
    const file = await fs.promises.open(
      resolution.path,
      fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || readFileVersion(stat) !== version) throw new Error(changed);
      let lineStart = -1;
      let cursor = 0;
      let column = 1;
      for (; i < matches.length && matches[i].filePath === filePath; i++) {
        const match = matches[i];
        signal?.throwIfAborted();
        if (lineStart !== match.lineStart || cursor > match.byteOffset) {
          lineStart = match.lineStart;
          cursor = lineStart;
          column = 1;
        }
        while (cursor < match.byteOffset) {
          signal?.throwIfAborted();
          const length = Math.min(buffer.length, match.byteOffset - cursor);
          const { bytesRead } = await file.read(buffer, 0, length, cursor);
          if (bytesRead === 0) throw new Error(changed);
          column += decoder.decode(buffer.subarray(0, bytesRead), { stream: true }).length;
          cursor += bytesRead;
        }
        column += decoder.decode().length;
        rows.push(grepPosition(resolution.path, match.line, column, match.match));
      }
      if (readFileVersion(await fs.promises.stat(resolution.path)) !== version)
        throw new Error(changed);
    } finally {
      await file.close();
    }
  }
  return rows;
}
