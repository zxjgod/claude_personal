// ============================================================
// Read Tool
// ============================================================

import * as fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import chalk from "chalk";
import { z } from "zod";
import { mediaTypeForFile, readMediaFile } from "../../media-attachment.js";
import {
  digestReadBytes,
  markRead,
  READ_DIGEST_BYTES,
  readFileVersion,
} from "../../read-tracker.js";
import type { Tool, ToolResult } from "../../types.js";
import { InputValidator } from "../../utils/input-validator.js";
import { type BuildToolConfig, buildTool } from "../registry.js";
import { isBinary } from "../utils/file.js";
import { resolveAllowedWorkspaceFile } from "../utils/path.js";

const DEFAULT_TEXT_LINES = 2000;
const RESEARCH_DEFAULT_LINES = 100;
const RESEARCH_MAX_LINES = 200;
const RESEARCH_PAGE_BYTES = 12 * 1024;
const MAX_LINE_CHARS = 2000;
const MAX_BUFFERED_TEXT_BYTES = 10 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const TEXT_COLUMNS_ONLY = "column is only supported for text files.";

function previewLength(prefix: string, length: number): number {
  if (length <= MAX_LINE_CHARS) return length;
  const last = prefix.charCodeAt(MAX_LINE_CHARS - 1);
  // Keep UTF-16 surrogate pairs intact at the preview boundary.
  return last >= 0xd800 && last <= 0xdbff ? MAX_LINE_CHARS - 1 : MAX_LINE_CHARS;
}

function numberedLine(lineNumber: number, prefix: string, length: number): string {
  const cut = previewLength(prefix, length);
  const suffix = cut < length ? ` …[+${length - cut} chars]` : "";
  return `${String(lineNumber).padStart(4)}: ${prefix.slice(0, cut)}${suffix}`;
}

function columnPage(
  lineNumber: number,
  column: number,
  preview: string,
  length: number,
): ToolResult {
  const remaining = length - (column - 1);
  if (remaining < 0) {
    return {
      content: "",
      error: `Column ${column} exceeds line ${lineNumber}'s ${length} UTF-16 code units.`,
    };
  }
  const first = preview.charCodeAt(0);
  if (first >= 0xdc00 && first <= 0xdfff) {
    return { content: "", error: `Column ${column} splits a character. Use column ${column - 1}.` };
  }
  const cut = previewLength(preview, remaining);
  const truncated = cut < remaining;
  const continuation = truncated
    ? `\n[Use offset ${lineNumber} with column ${column + cut} to continue.]`
    : "";
  return {
    content: `${String(lineNumber).padStart(4)}:${column}: ${preview.slice(0, cut)}${continuation}`,
    truncated,
    metadata: { linesRead: 1, summary: "Read 1 line" },
  };
}

function binaryRead(filePath: string, column?: number): ToolResult {
  return column === undefined
    ? { content: `[Binary file: ${filePath}]` }
    : { content: "", error: TEXT_COLUMNS_ONLY };
}

async function* readTextChunks(
  file: FileHandle,
  prefix: Buffer,
  size: number,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8");
  const chunk = Buffer.alloc(READ_CHUNK_BYTES);
  signal?.throwIfAborted();
  yield decoder.write(prefix);
  for (let position = prefix.length; position < size; ) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(
      chunk,
      0,
      Math.min(chunk.length, size - position),
      position,
    );
    if (bytesRead === 0) throw new Error("File ended during the read. Read it again.");
    position += bytesRead;
    yield decoder.write(chunk.subarray(0, bytesRead));
  }
  const tail = decoder.end();
  if (tail) yield tail;
}

interface TextSelection {
  offset: number;
  limit: number;
  column?: number;
  maxBytes?: number;
}

/** Keep only requested rows and at most one bounded preview of an unfinished line. */
async function renderTextWindow(
  chunks: AsyncIterable<string> | Iterable<string>,
  { offset, limit, column, maxBytes = MAX_BUFFERED_TEXT_BYTES }: TextSelection,
): Promise<ToolResult> {
  const columnIndex = (column ?? 1) - 1;
  const rows: string[] = [];
  let outputBytes = 0;
  let lineNumber = 1;
  let linePrefix = "";
  let lineLength = 0;
  let last = "";
  let lineTruncated = false;

  const result = (nextOffset?: number): ToolResult => {
    let content = rows.join("\n");
    if (nextOffset !== undefined) content += `\n[Use offset ${nextOffset} to continue.]`;
    else if (offset > lineNumber) {
      if (column !== undefined)
        return { content: "", error: `Line ${offset} exceeds the file's ${lineNumber} lines.` };
      content = `[offset ${offset} exceeds the file's ${lineNumber} lines]`;
    }
    return {
      content,
      truncated: lineTruncated || nextOffset !== undefined,
      metadata: {
        linesRead: rows.length,
        summary: rows.length === 1 ? "Read 1 line" : `Read ${rows.length} lines`,
      },
    };
  };
  const appendLine = (): ToolResult | undefined => {
    const length = last === "\r" ? lineLength - 1 : lineLength;
    if (column !== undefined) return columnPage(lineNumber, column, linePrefix, length);
    const row = numberedLine(lineNumber, linePrefix, length);
    const rowBytes = Buffer.byteLength(row, "utf8") + 1;
    if (outputBytes + rowBytes > maxBytes) return result(lineNumber);
    rows.push(row);
    outputBytes += rowBytes;
    lineTruncated ||= length > MAX_LINE_CHARS;
    linePrefix = "";
    lineLength = 0;
    last = "";
    return undefined;
  };

  for await (const chunk of chunks) {
    for (let start = 0; start < chunk.length; ) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (lineNumber >= offset && end > start) {
        const remaining = MAX_LINE_CHARS - linePrefix.length;
        const previewStart = start + Math.max(0, columnIndex - lineLength);
        if (remaining > 0 && previewStart < end)
          linePrefix += chunk.slice(previewStart, Math.min(end, previewStart + remaining));
        last = chunk[end - 1];
        lineLength += end - start;
        // An explicit column window only needs to know that another fragment exists.
        const visibleLength = last === "\r" ? lineLength - 1 : lineLength;
        if (column !== undefined && visibleLength > columnIndex + MAX_LINE_CHARS)
          return columnPage(lineNumber, column, linePrefix, visibleLength);
      }
      if (newline < 0) break;
      if (lineNumber >= offset) {
        const page = appendLine();
        if (page) return page;
      }
      lineNumber++;
      if (rows.length === limit) return result(lineNumber);
      start = newline + 1;
    }
  }
  // Match split("\n"): even a final newline leaves an empty last line.
  return (lineNumber >= offset ? appendLine() : undefined) ?? result();
}

async function readLargeText(
  filePath: string,
  stat: fs.Stats,
  selection: TextSelection,
  signal?: AbortSignal,
): Promise<{ prefix: Buffer; result: ToolResult }> {
  signal?.throwIfAborted();
  const file = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
  );
  const version = readFileVersion(stat);
  const changed = "File changed on disk during the read. Read it again.";
  try {
    const opened = await file.stat();
    if (!opened.isFile() || readFileVersion(opened) !== version) throw new Error(changed);
    const prefix = Buffer.alloc(READ_DIGEST_BYTES);
    for (let position = 0; position < prefix.length; ) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(prefix, position, prefix.length - position, position);
      if (bytesRead === 0) throw new Error(changed);
      position += bytesRead;
    }
    const result = isBinary(prefix)
      ? binaryRead(filePath, selection.column)
      : await renderTextWindow(readTextChunks(file, prefix, stat.size, signal), selection);
    signal?.throwIfAborted();
    if (readFileVersion(await fs.promises.stat(filePath)) !== version) throw new Error(changed);
    return { prefix, result };
  } finally {
    await file.close();
  }
}

const ReadSchema = z.strictObject({
  filePath: z.string().describe("The absolute path to the file to read"),
  offset: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Line number to start reading from (1-based)"),
  limit: z.number().int().min(1).optional().describe("Maximum number of lines to read"),
  column: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Starting UTF-16 column (1-based) on the line at offset. Reads one line fragment."),
  pages: z
    .string()
    .optional()
    .describe('PDF page or range (1-based), e.g. "1" or "2-5"; at most 5 pages, default first 5'),
});

function readPrompt(window: string): string {
  return (
    "Read a file from the local filesystem. Returns text content with line numbers (4-space padded). " +
    "Parameters: file_path (required, absolute path to the file; `filePath` " +
    "is also accepted), " +
    "offset (optional, line number to start reading from, 1-based), " +
    `limit (optional, maximum number of lines to read, ${window}). ` +
    "For part of a long line, set column (1-based UTF-16 column) and use offset for its line number; omit limit or set it to 1. " +
    "Images (PNG/JPG/GIF/WebP) are returned as visual content blocks. " +
    "Videos (MP4/MOV/WebM/MKV) return sampled frames, not sound or continuous motion. " +
    "WAV/MP3 recordings require an audio-capable model. Never infer omitted media content. " +
    "PDFs are processed locally into page text and PNG images; pages selects a 1-based page/range (maximum 5 per read, default first 5). " +
    "Use pages for PDFs and offset/limit for text, including large files. Text-only models receive extracted PDF text without page images."
  );
}

const readConfig = {
  name: "read",
  description: "Read a file from the local filesystem",
  promptDescription: readPrompt(`default ${DEFAULT_TEXT_LINES}`),
  schema: ReadSchema,
  isReadOnly: true,
  isConcurrencySafe: true,
  // Keep normal reads intact. After context overflow an archived result can
  // be opened again with a smaller offset/limit window.
  maxResultSizeChars: Number.POSITIVE_INFINITY,
  getPath: (input) => input.filePath,

  async call(input, context, research = false): Promise<ToolResult> {
    // P1: Validate file path input (boundary enforcement follows below via
    // resolveInWorkspace — InputValidator only checks shape/patterns).
    const pathValidation = InputValidator.validateFilePath(input.filePath);
    if (!pathValidation.valid) {
      return { content: "", error: pathValidation.error };
    }

    // Defense in depth (Top10 follow-up A9): the tool itself enforces the
    // full boundary + blocked-path policy (raw input AND resolved/realpath
    // forms) instead of relying on the executor's system-level check — a
    // caller that invokes ReadTool.call directly gets the same protection.
    const resolution = resolveAllowedWorkspaceFile(
      input.filePath,
      context.workspaceRoot,
      context.allowedDirectories,
    );
    if (!resolution.ok) {
      return { content: "", error: resolution.error };
    }
    const filePath = resolution.path;

    try {
      const stat = fs.statSync(filePath);

      if (stat.isDirectory()) {
        return {
          content: "",
          error: `"${input.filePath}" is a directory, not a file`,
        };
      }

      if (!stat.isFile()) return { content: "", error: "Read requires a regular file." };
      const mediaType = mediaTypeForFile(filePath);
      const isPdf = mediaType === "application/pdf";
      const column = input.column;
      if (column !== undefined) {
        if (mediaType) return { content: "", error: TEXT_COLUMNS_ONLY };
        if (input.limit !== undefined && input.limit !== 1)
          return { content: "", error: "column reads a single line; omit limit or set it to 1." };
      }
      if (input.pages !== undefined && !isPdf)
        return {
          content: "",
          error: "pages is only supported for PDF files; use offset/limit for text.",
        };
      if (isPdf && (input.offset !== undefined || input.limit !== undefined))
        return { content: "", error: 'PDF reads use pages (e.g. "1-5"), not offset/limit.' };

      // Use the snapshot being returned, including when PDF rendering yields
      // to an external edit. Speculative results promote on delivery only.
      const version = readFileVersion(stat);
      const recordSnapshot = (prefix: Buffer) => {
        const digest = digestReadBytes(prefix);
        if (context.speculative)
          return {
            readPath: filePath,
            readMtimeMs: stat.mtimeMs,
            readDigest: digest,
            readVersion: version,
          };
        markRead(context.sessionId, filePath, stat.mtimeMs, { size: stat.size, digest, version });
        return {};
      };
      const offset = input.offset ?? 1;
      const limit = research
        ? Math.min(input.limit ?? RESEARCH_DEFAULT_LINES, RESEARCH_MAX_LINES)
        : (input.limit ?? DEFAULT_TEXT_LINES);
      const selection = {
        offset,
        limit,
        column,
        maxBytes: research ? RESEARCH_PAGE_BYTES : undefined,
      };
      const completeTextRead = (result: ToolResult, prefix: Buffer): ToolResult => {
        if (result.error) return result;
        return {
          ...result,
          metadata: { ...result.metadata, fileSize: stat.size, ...recordSnapshot(prefix) },
        };
      };

      if (mediaType) {
        const { result, snapshot } = await readMediaFile(
          filePath,
          mediaType,
          context.modelConfig,
          context.abortSignal,
          input.pages,
        );
        return {
          ...result,
          content: `[Read ${isPdf ? "PDF" : mediaType}: ${input.filePath}]\n${result.content}`,
          metadata: {
            ...result.metadata,
            fileSize: stat.size,
            ...(snapshot ? recordSnapshot(snapshot) : {}),
          },
        };
      }
      if (stat.size > MAX_BUFFERED_TEXT_BYTES) {
        const { prefix, result } = await readLargeText(
          filePath,
          stat,
          selection,
          context.abortSignal,
        );
        return completeTextRead(result, prefix);
      }

      const buffer = fs.readFileSync(filePath);

      if (isBinary(buffer)) {
        return completeTextRead(binaryRead(filePath, column), buffer);
      }

      // Render notebooks structurally so the model can reason about cells
      // without parsing a large JSON blob. Keep outputs bounded and preserve
      // source line numbering inside each cell.
      if (column === undefined && filePath.toLowerCase().endsWith(".ipynb")) {
        try {
          const notebook = JSON.parse(buffer.toString("utf-8")) as {
            cells?: Array<{
              cell_type?: string;
              source?: string | string[];
              outputs?: unknown[];
              execution_count?: number | null;
            }>;
          };
          if (Array.isArray(notebook.cells)) {
            const rendered = notebook.cells
              .map((cell, index) => {
                const source = Array.isArray(cell.source)
                  ? cell.source.join("")
                  : String(cell.source ?? "");
                const lines = source
                  .split("\n")
                  .map((line, i) => `${String(i + 1).padStart(4, " ")}: ${line}`)
                  .join("\n");
                const outputCount = Array.isArray(cell.outputs) ? cell.outputs.length : 0;
                return `Cell ${index} [${cell.cell_type ?? "unknown"}]${cell.execution_count != null ? ` execution=${cell.execution_count}` : ""}${outputCount ? ` outputs=${outputCount}` : ""}\n${lines}`;
              })
              .join("\n\n");
            return {
              content: rendered || "(empty notebook)",
              metadata: {
                fileSize: stat.size,
                summary: `Read notebook (${notebook.cells.length} cells)`,
                linesRead: rendered.split("\n").length,
                ...recordSnapshot(buffer),
              },
            };
          }
        } catch {
          // Invalid notebook JSON falls through to normal text rendering.
        }
      }

      // Keep page boundaries and continuation offsets identical for buffered and streamed files.
      if (research) {
        return completeTextRead(
          await renderTextWindow([buffer.toString("utf-8")], selection),
          buffer,
        );
      }
      const lines = buffer.toString("utf-8").split("\n");
      if (column !== undefined) {
        const line = lines[offset - 1];
        if (line === undefined)
          return { content: "", error: `Line ${offset} exceeds the file's ${lines.length} lines.` };
        const length = line.endsWith("\r") ? line.length - 1 : line.length;
        return completeTextRead(
          columnPage(offset, column, line.slice(column - 1, column - 1 + MAX_LINE_CHARS), length),
          buffer,
        );
      }
      const end = offset - 1 + limit;
      // Strip trailing `\r` from CRLF files. The `\r` is invisible in the
      // terminal but pollutes every line the model sees; showing it would
      // push the model to embed `\r` into Edit old_string/new_string. (Edit
      // is CRLF-tolerant on match, so LF-only search text still works.)
      let lineTruncated = false;
      const rows = lines.slice(offset - 1, end).map((line, index) => {
        const length = line.endsWith("\r") ? line.length - 1 : line.length;
        lineTruncated ||= length > MAX_LINE_CHARS;
        return numberedLine(offset + index, line, length);
      });

      return {
        content: rows.join("\n"),
        truncated: end < lines.length || lineTruncated,
        metadata: {
          linesRead: rows.length,
          fileSize: stat.size,
          summary: rows.length === 1 ? "Read 1 line" : `Read ${rows.length} lines`,
          ...recordSnapshot(buffer),
        },
      };
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno?.code === "ENOENT") {
        return {
          content: "",
          error:
            `File not found: ${input.filePath}\n` +
            chalk.gray(
              `   Hint: check the path, or use the Glob tool to search for it (e.g. "*.ts")`,
            ),
        };
      }
      if (errno?.code === "EACCES") {
        return {
          content: "",
          error:
            `Permission denied: cannot read "${input.filePath}"\n` +
            chalk.gray("   Hint: check the file permissions"),
        };
      }
      if (errno?.code === "EISDIR") {
        return {
          content: "",
          error:
            `Path is a directory, not a file: ${input.filePath}\n` +
            chalk.gray("   Hint: use the Glob tool to list directory contents"),
        };
      }
      return {
        content: "",
        error: `Error reading file: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },

  async checkPermissions(_input, _context) {
    return { allowed: true }; // Read-only, always allowed
  },
} satisfies BuildToolConfig<typeof ReadSchema>;

export const ReadTool: Tool = buildTool(readConfig);

export const ResearchReadTool: Tool = buildTool({
  ...readConfig,
  promptDescription: readPrompt(
    `default ${RESEARCH_DEFAULT_LINES}, at most ${RESEARCH_MAX_LINES} lines or ${RESEARCH_PAGE_BYTES / 1024} KiB per text page; use the returned offset for more`,
  ),
  call: (input, context) => readConfig.call(input, context, true),
});
