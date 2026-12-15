import { isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import * as path from "node:path";
import { sanitizeTerminalText } from "../../tui/terminal-width.js";
import type { ContentBlock, ModelConfig } from "../../types.js";
import { imageMediaType } from "./file.js";
import { fileRefTokens } from "./file-ref-tokens.js";
import { resolveAllowedWorkspaceFile } from "./path.js";

const MAX_FILE_BYTES = 100_000;
const MAX_PROMPT_FILES = 16;
const MAX_PROMPT_TEXT_BYTES = 4 * MAX_FILE_BYTES;
const MAX_PROMPT_MEDIA_BYTES = 20 * 1024 * 1024;

export interface FileRefResult {
  text: string;
  attachments: string[];
  notes: string[];
}

interface WorkspaceFile {
  ref: string;
  label: string;
  absolute: string;
  size: number;
}

function* workspaceFiles(input: string, workspaceRoot: string, notes: string[]) {
  const seen = new Set<string>();
  const realFiles = new Set<string>();
  for (const token of fileRefTokens(input)) {
    if (!token.closed || !token.filePath || seen.has(token.filePath)) continue;
    seen.add(token.filePath);
    const label = sanitizeTerminalText(input.slice(token.start, token.end));
    const relative = path.relative(workspaceRoot, path.resolve(workspaceRoot, token.filePath));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      notes.push(`  ⚠︎  ${label} is outside the workspace — skipped`);
      continue;
    }
    try {
      const target = resolveAllowedWorkspaceFile(token.filePath, workspaceRoot);
      if (!target.ok) {
        const reason = target.error.includes("outside workspace")
          ? "is outside the workspace"
          : "cannot be accessed";
        notes.push(`  ⚠︎  ${label} ${reason} — skipped`);
        continue;
      }
      const key = process.platform === "win32" ? target.path.toLowerCase() : target.path;
      if (realFiles.has(key)) continue;
      realFiles.add(key);
      const stat = fs.statSync(target.path);
      if (!stat.isFile()) {
        notes.push(`  ⚠︎  ${label} is not a file — skipped`);
        continue;
      }
      yield { ref: token.filePath, label, absolute: target.path, size: stat.size };
    } catch {
      notes.push(`  ⚠︎  ${label} not found — skipped`);
    }
  }
}

function textAttachment(file: WorkspaceFile): string {
  if (file.size > MAX_FILE_BYTES) throw new Error(`is too large (${file.size} bytes)`);
  if (imageMediaType(file.absolute)) throw new Error("is not a text file");
  const fd = fs.openSync(file.absolute, "r");
  try {
    // Read at most the checked size plus one byte, even when the file grows.
    const bytes = Buffer.alloc(file.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = fs.readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used > file.size) throw new Error("changed while being read");
    const data = bytes.subarray(0, used);
    if (!isUtf8(data)) throw new Error("is not a UTF-8 text file");
    const contents = data.toString("utf8");
    // NUL and other control bytes distinguish binary even when valid UTF-8.
    for (const byte of data) {
      if (byte < 0x20 && byte !== 9 && byte !== 10 && byte !== 13 && byte !== 12)
        throw new Error("is a binary file");
    }
    const attribute = file.ref
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    return [
      `<file path="${attribute}" attached_by="@file">`,
      `The contents below were already attached from ${file.label}. Do not call the read tool for this file again unless you specifically need fresh line-numbered content or suspect the file changed.`,
      contents,
      "</file>",
    ].join("\n");
  } finally {
    fs.closeSync(fd);
  }
}

function skipNote(file: WorkspaceFile, error: unknown) {
  const reason = error instanceof Error ? sanitizeTerminalText(error.message) : "could not be read";
  return `  ⚠︎  ${file.label} — ${reason} — skipped`;
}

/** Synchronous text-only expansion for callers which consume string attachments. */
export function expandFileRefs(input: string, workspaceRoot: string): FileRefResult {
  const attachments: string[] = [];
  const notes: string[] = [];
  for (const file of workspaceFiles(input, workspaceRoot, notes)) {
    try {
      attachments.push(textAttachment(file));
      notes.push(`  📎 attached ${file.label} (${file.size} bytes)`);
    } catch (error) {
      notes.push(skipNote(file, error));
    }
  }
  return { text: input, attachments, notes };
}

/** Attach the contents referenced by a prompt, in the user's order. */
export async function expandPromptRefs(
  input: string,
  workspaceRoot: string,
  config?: ModelConfig,
  signal?: AbortSignal,
): Promise<{ text: string; blocks: ContentBlock[]; notes: string[] }> {
  const blocks: ContentBlock[] = [];
  const notes: string[] = [];
  let files = 0;
  let textBytes = 0;
  let mediaBytes = 0;
  signal?.throwIfAborted();
  for (const file of workspaceFiles(input, workspaceRoot, notes)) {
    if (++files > MAX_PROMPT_FILES) {
      notes.push(
        `  ⚠︎  Only the first ${MAX_PROMPT_FILES} referenced files can be processed per prompt.`,
      );
      break;
    }
    try {
      const { readMediaAttachment } = await import("../../media-attachment.js");
      const media = await readMediaAttachment(file.absolute, config, signal);
      signal?.throwIfAborted();
      const attached: ContentBlock[] = media
        ? [{ type: "text", text: `Attachment ${file.label}:` }, ...media]
        : [{ type: "text", text: textAttachment(file) }];
      let nextText = textBytes;
      let nextMedia = mediaBytes;
      for (const block of attached) {
        if (block.type === "text") nextText += Buffer.byteLength(block.text);
        else if (block.source.type === "base64")
          nextMedia += Buffer.byteLength(block.source.data ?? "", "base64");
      }
      if (nextText > MAX_PROMPT_TEXT_BYTES || nextMedia > MAX_PROMPT_MEDIA_BYTES)
        throw new Error("exceeds the combined attachment budget for this prompt");
      blocks.push(...attached);
      textBytes = nextText;
      mediaBytes = nextMedia;
      notes.push(`  📎 attached ${file.label} (${file.size} bytes)`);
    } catch (error) {
      signal?.throwIfAborted();
      notes.push(skipNote(file, error));
    }
  }
  return { text: input, blocks, notes };
}
