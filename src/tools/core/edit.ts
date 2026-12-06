// ============================================================
// Edit Tool (Search/Replace — the most critical tool!)
// ============================================================

import * as fs from "node:fs";
import chalk from "chalk";
import { z } from "zod";
import { recordChange } from "../../change-tracker.js";
import { withCheckpointedFileEdit } from "../../checkpoint.js";
import { checkDangerousPattern, isBlockedPath } from "../../permissions.js";
import { checkReadBeforeEdit } from "../../read-tracker.js";
import type { Tool, ToolResult } from "../../types.js";
import { invalidateToolWritableScopes } from "../../utils/fs-cache.js";
import { buildTool } from "../registry.js";
import {
  crlfTolerantPair,
  diffDisplayLines,
  generateSimpleDiff,
  spliceAll,
} from "../utils/diff.js";
import { relForDisplay, resolveInWorkspace, statMtimeMs } from "../utils/path.js";

const EditPositionSchema = z.strictObject({
  line: z.number().int().min(1).describe("1-based line number where old_string begins"),
  column: z.number().int().min(1).describe("1-based UTF-16 column where old_string begins"),
});

type EditPosition = z.infer<typeof EditPositionSchema>;
interface EditChange {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
  position?: EditPosition;
}

function locatePosition(content: string, position: EditPosition) {
  const { line, column } = position;
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1)
    return undefined;
  let lineStart = 0;
  let lineNumber = 1;
  let newline = content.indexOf("\n");
  while (lineNumber < line && newline !== -1) {
    lineStart = newline + 1;
    lineNumber++;
    newline = content.indexOf("\n", lineStart);
  }
  let end = newline < 0 ? content.length : newline;
  if (end > lineStart && content[end - 1] === "\r") end--;
  const index = lineStart + column - 1;
  return {
    line: lineNumber,
    lineStart,
    anchor: Math.min(index, end),
    index: lineNumber === line && index <= end ? index : undefined,
  };
}

function splitsCharacter(content: string, index: number): boolean {
  // UTF-8 decoding produces paired surrogates, so a low surrogate is inside a character.
  const codeUnit = content.charCodeAt(index);
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

const POSITION_HINT_COUNT = 3;
const POSITION_HINT_RADIUS = 32 * 1024;

function nearbyMatchPositions(
  content: string,
  oldString: string,
  location: NonNullable<ReturnType<typeof locatePosition>>,
): string[] {
  const { anchor, line, lineStart } = location;
  let start = Math.max(0, anchor - POSITION_HINT_RADIUS);
  const end = Math.min(content.length, anchor + POSITION_HINT_RADIUS);
  if (oldString.length > end - start) return [];
  // Ignore a partial preceding line rather than scanning outside the window for its column.
  if (start > 0 && start < lineStart && content[start - 1] !== "\n")
    start = content.indexOf("\n", start) + 1;
  const text = content.slice(start, end);
  const center = anchor - start;
  const patterns = [oldString];
  if (oldString.includes("\n") && !oldString.includes("\r") && text.includes("\r\n"))
    patterns.push(oldString.replace(/\n/g, "\r\n"));

  const hits = new Set<number>();
  for (const pattern of patterns) {
    let left = text.lastIndexOf(pattern, center);
    let right = text.indexOf(pattern, center + 1);
    for (let step = 0; step < POSITION_HINT_COUNT && (left >= 0 || right >= 0); step++) {
      for (const offset of [left, right]) {
        if (offset < 0) continue;
        const index = start + offset;
        if (splitsCharacter(content, index) || splitsCharacter(content, index + pattern.length))
          continue;
        if (content[index] === "\n" && content[index - 1] === "\r") continue;
        hits.add(offset);
      }
      if (left >= 0) left = left === 0 ? -1 : text.lastIndexOf(pattern, left - 1);
      if (right >= 0) right = text.indexOf(pattern, right + 1);
    }
  }
  if (hits.size === 0) return [];

  let firstLine = line;
  for (let offset = text.indexOf("\n"); offset >= 0 && start + offset < lineStart; ) {
    firstLine--;
    offset = text.indexOf("\n", offset + 1);
  }
  return [...hits]
    .sort((a, b) => Math.abs(a - center) - Math.abs(b - center) || a - b)
    .slice(0, POSITION_HINT_COUNT)
    .map((offset) => {
      let matchLine = firstLine;
      let matchLineStart = Math.min(start, lineStart);
      for (let newline = text.indexOf("\n"); newline >= 0 && newline < offset; ) {
        matchLine++;
        matchLineStart = start + newline + 1;
        newline = text.indexOf("\n", newline + 1);
      }
      return `(line ${matchLine}, column ${start + offset - matchLineStart + 1})`;
    });
}

function positionMismatch(
  content: string,
  oldString: string,
  error: string,
  location?: NonNullable<ReturnType<typeof locatePosition>>,
) {
  const matches = location && nearbyMatchPositions(content, oldString, location);
  return {
    error: matches?.length
      ? `${error} Nearby exact matches for old_string (1-based UTF-16): ${matches.join(", ")}. Choose the intended match before retrying.`
      : `${error} Re-read that location before editing.`,
  };
}

function selectEdit(
  content: string,
  change: EditChange,
): { oldStr: string; newStr: string; index: number; count: number } | { error: string } {
  const { position, old_string, new_string } = change;
  if (!old_string) return { error: "old_string must not be empty." };
  if (position !== undefined) {
    if (change.replace_all === true) return { error: "position cannot be used with replace_all." };
    const positioned = locatePosition(content, position);
    const index = positioned?.index;
    const location = `line ${position.line}, column ${position.column}`;
    if (index === undefined)
      return positionMismatch(
        content,
        old_string,
        `The position at ${location} is outside the file.`,
        positioned,
      );
    if (splitsCharacter(content, index))
      return { error: `The position at ${location} splits a character.` };
    const pair = crlfTolerantPair(content, old_string, new_string, index);
    if (!content.startsWith(pair.oldStr, index))
      return positionMismatch(
        content,
        old_string,
        `old_string does not match at ${location}.`,
        positioned,
      );
    if (splitsCharacter(content, index + pair.oldStr.length))
      return { error: `old_string ends inside a character in the match at ${location}.` };
    return { ...pair, index, count: 1 };
  }

  const pair = crlfTolerantPair(content, old_string, new_string);
  const index = content.indexOf(pair.oldStr);
  let count = 0;
  for (
    let found = index;
    found >= 0;
    found = content.indexOf(pair.oldStr, found + pair.oldStr.length)
  ) {
    count++;
  }
  return { ...pair, index, count };
}

const EditSchema = z.strictObject({
  filePath: z.string().describe("The absolute path to the file to edit"),
  old_string: z
    .string()
    .min(1, "old_string must not be empty")
    .describe(
      "The exact text to replace. If not unique, provide its position or more surrounding context.",
    ),
  new_string: z.string().describe("The text to replace it with. Use empty string to delete."),
  position: EditPositionSchema.optional().describe(
    "Edit a match only at this starting line and column. Omit replace_all.",
  ),
  replace_all: z
    .boolean()
    .optional()
    .describe(
      "Replace every occurrence of old_string instead of requiring a unique match. Defaults to false.",
    ),
});

export const EditTool: Tool = buildTool({
  name: "edit",
  description: "Make precise edits using search/replace",
  promptDescription:
    "Make precise edits using search/replace. " +
    "IMPORTANT: old_string must match EXACTLY including whitespace and indentation. " +
    "If the match is not unique, pass position with its 1-based line and UTF-16 column, add more context, or use replace_all: true. " +
    "Position identifies the first character of old_string, including any indentation; earlier edits can shift line numbers. " +
    "Parameters: file_path (required, absolute path; `filePath` is also accepted), " +
    "old_string (required, exact text to find), " +
    "new_string (required, replacement text, use empty string to delete), " +
    "position (optional, {line, column} where old_string must start), " +
    "replace_all (optional, replace all occurrences; cannot be combined with position). " +
    "Send planned replacements together as separate Edit calls in a single response when their inputs are already known. " +
    "Edits run in the order you list them, including multiple edits to the same file. " +
    "Wait for a result before choosing any next replacement that depends on inspecting that result. " +
    "Never use this to rewrite entire files — use for targeted changes only.",
  schema: EditSchema,
  isReadOnly: false,
  isConcurrencySafe: false, // Same file edits must be serial
  getPath: (input) => input.filePath,

  async call(input, context): Promise<ToolResult> {
    const resolution = resolveInWorkspace(
      input.filePath,
      context.workspaceRoot,
      context.allowedDirectories,
    );
    if (!resolution.ok) {
      return { content: "", error: resolution.error };
    }
    const filePath = resolution.path;

    if (isBlockedPath(filePath, context.workspaceRoot)) {
      return {
        content: "",
        error: `Access denied: "${input.filePath}" is a blocked path`,
      };
    }

    try {
      return withCheckpointedFileEdit(context, filePath, (write): ToolResult => {
        const statBefore = statMtimeMs(filePath);
        const gate = checkReadBeforeEdit(context.sessionId, filePath, statBefore);
        if (!gate.ok) {
          return { content: "", error: gate.reason! };
        }

        const content = fs.readFileSync(filePath, "utf-8");
        // A no-op edit still rewrites the file and refreshes the read tracker —
        // refuse it instead of corrupting freshness bookkeeping.
        if (input.old_string === input.new_string) {
          return {
            content: "",
            error: "old_string and new_string are identical — nothing to change.",
          };
        }
        const selected = selectEdit(content, input);
        if ("error" in selected) return { content: "", error: selected.error };
        const { oldStr, newStr, index: idx, count } = selected;
        const replaceAll = input.replace_all === true;

        if (count === 0) {
          return {
            content: "",
            error:
              `old_string not found in file. Tip: re-read the file to ensure ` +
              `exact whitespace and indentation match.`,
          };
        }

        if (count > 1 && !replaceAll) {
          return {
            content: "",
            error:
              `Found ${count} matches for old_string. Provide more surrounding ` +
              `context, use position, or set replace_all: true.`,
          };
        }

        // Replace via index-based splicing instead of String.replace, which
        // would interpret special patterns ($&, $1, $`, $') in new_string and
        // silently corrupt the content.
        let newContent: string;
        if (replaceAll) {
          newContent = spliceAll(content, oldStr, newStr);
        } else {
          newContent = content.slice(0, idx) + newStr + content.slice(idx + oldStr.length);
        }
        write(newContent);
        invalidateToolWritableScopes(context); // M3: listing cache

        // Generate a simple diff
        const diff = generateSimpleDiff(oldStr, newStr);
        // Display-only companion carrying absolute file line numbers for the TUI
        // gutter. Kept out of `content` so the model-facing result is unchanged.
        const startLine = input.position?.line ?? content.slice(0, idx).split("\n").length;
        const diffLines = diffDisplayLines(oldStr, newStr, startLine);
        const summary = replaceAll
          ? `Edit applied to ${input.filePath} (${count} occurrence${count > 1 ? "s" : ""}):`
          : input.position
            ? `Edit applied to ${input.filePath} at line ${input.position.line}, column ${input.position.column}:`
            : `Edit applied to ${input.filePath}:`;
        recordChange(
          context.sessionId,
          relForDisplay(filePath, context.workspaceRoot),
          "modified",
          diff,
        );
        return {
          content: `${summary}\n${diff}`,
          metadata: { fileSize: Buffer.byteLength(newContent, "utf-8"), diffLines },
        };
      });
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno.code === "ENOENT") {
        return {
          content: "",
          error:
            `File not found: ${input.filePath}\n` +
            chalk.gray(
              "   Hint: cannot edit a non-existent file; use the Write tool to create it first",
            ),
        };
      }
      if (errno.code === "EACCES") {
        return {
          content: "",
          error:
            `Permission denied: cannot edit "${input.filePath}"\n` +
            chalk.gray("   Hint: check the file permissions"),
        };
      }
      if (errno.code === "EBUSY" || errno.code === "ETXTBSY") {
        return {
          content: "",
          error:
            `File is in use: ${input.filePath}\n` +
            chalk.gray("   Hint: the file may be open in another program; close it and retry"),
        };
      }
      return {
        content: "",
        error: `Error editing file: ${errno.message}`,
      };
    }
  },

  async checkPermissions(input, context) {
    const danger = checkDangerousPattern(
      "edit",
      input,
      context.workspaceRoot,
      context.allowedDirectories,
    );
    if (danger.dangerous) {
      return { allowed: false, reason: danger.reason! };
    }
    return { allowed: true };
  },
});

// ============================================================
// MultiEdit Tool — atomic batch edits on a single file
// ============================================================

const MultiEditSchema = z.strictObject({
  filePath: z.string().describe("The absolute path to the file to edit"),
  edits: z
    .array(
      z.strictObject({
        old_string: z
          .string()
          .min(1, "old_string must not be empty")
          .describe("Text to find (exact match)"),
        new_string: z.string().describe("Replacement text"),
        position: EditPositionSchema.optional().describe(
          "Starting line and column in the text after earlier edits. Omit replace_all.",
        ),
        replace_all: z
          .boolean()
          .optional()
          .describe("Replace all occurrences of this edit's old_string"),
      }),
    )
    .describe(
      "Ordered list of edits. Each is {old_string, new_string, position?, replace_all?}. " +
        "Applied sequentially; all must succeed or none are written.",
    ),
});

export const MultiEditTool: Tool = buildTool({
  name: "multi_edit",
  description: "Apply multiple search/replace edits to a single file atomically",
  promptDescription:
    "Apply multiple search/replace edits to ONE file in a single atomic operation. " +
    "Use when you need to make several changes to the same file — all edits succeed or none are written. " +
    "Parameters: file_path (required, absolute path; `filePath` is also accepted), " +
    "edits (required, array of {old_string, new_string, position?, replace_all?}). " +
    "Edits apply in order; each sees the result of previous edits. position gives the 1-based line and UTF-16 column where old_string must start. " +
    "If ANY edit fails, NO changes are written. Prefer this over multiple edit calls.",
  schema: MultiEditSchema,
  isReadOnly: false,
  isConcurrencySafe: false, // Same file — must be serial
  getPath: (input) => input.filePath,

  async call(input, context): Promise<ToolResult> {
    const resolution = resolveInWorkspace(
      input.filePath,
      context.workspaceRoot,
      context.allowedDirectories,
    );
    if (!resolution.ok) {
      return { content: "", error: resolution.error };
    }
    const filePath = resolution.path;

    if (isBlockedPath(filePath, context.workspaceRoot)) {
      return {
        content: "",
        error: `Access denied: "${input.filePath}" is a blocked path`,
      };
    }

    if (!Array.isArray(input.edits) || input.edits.length === 0) {
      return { content: "", error: "edits must be a non-empty array" };
    }

    try {
      return withCheckpointedFileEdit(context, filePath, (write): ToolResult => {
        const statBefore = statMtimeMs(filePath);
        const gate = checkReadBeforeEdit(context.sessionId, filePath, statBefore);
        if (!gate.ok) {
          return { content: "", error: gate.reason! };
        }

        const original = fs.readFileSync(filePath, "utf-8");
        let working = original;

        // Apply edits in memory; bail out before writing if any fails.
        for (let i = 0; i < input.edits.length; i++) {
          const edit = input.edits[i];

          if (typeof edit.old_string !== "string" || typeof edit.new_string !== "string") {
            return {
              content: "",
              error: `Edit #${i + 1}: old_string and new_string are required.`,
            };
          }

          // Both positions and exact matches refer to the text after earlier edits.
          const selected = selectEdit(working, edit);
          if ("error" in selected)
            return {
              content: "",
              error: `Edit #${i + 1}: ${selected.error} No changes were written.${
                edit.position
                  ? " Positions refer to the text after earlier edits in this batch. Retry the full batch with the corrected position."
                  : ""
              }`,
            };
          const { oldStr, newStr, index: idx, count } = selected;
          const replace_all = edit.replace_all;

          if (count === 0) {
            return {
              content: "",
              error:
                `Edit #${i + 1}: old_string not found (after previous edits applied). ` +
                `No changes were written.`,
            };
          }
          if (count > 1 && replace_all !== true) {
            return {
              content: "",
              error:
                `Edit #${i + 1}: found ${count} matches. Add context, use position, ` +
                `or set replace_all: true. No changes were written.`,
            };
          }

          if (replace_all === true) {
            working = spliceAll(working, oldStr, newStr);
          } else {
            working = working.slice(0, idx) + newStr + working.slice(idx + oldStr.length);
          }
        }

        // All edits succeeded — commit once.
        write(working);
        invalidateToolWritableScopes(context); // M3: listing cache

        recordChange(
          context.sessionId,
          relForDisplay(filePath, context.workspaceRoot),
          "modified",
          `${input.edits.length} edits`,
        );

        return {
          content: `Applied ${input.edits.length} edits to ${input.filePath} atomically.`,
          metadata: { fileSize: Buffer.byteLength(working, "utf-8") },
        };
      });
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno.code === "ENOENT") {
        return {
          content: "",
          error:
            `File not found: ${input.filePath}\n` +
            chalk.gray(
              "   Hint: cannot edit a non-existent file; use the Write tool to create it first",
            ),
        };
      }
      if (errno.code === "EACCES") {
        return {
          content: "",
          error:
            `Permission denied: cannot edit "${input.filePath}"\n` +
            chalk.gray("   Hint: check the file permissions"),
        };
      }
      if (errno.code === "EBUSY" || errno.code === "ETXTBSY") {
        return {
          content: "",
          error:
            `File is in use: ${input.filePath}\n` +
            chalk.gray("   Hint: the file may be open in another program; close it and retry"),
        };
      }
      return { content: "", error: `Error editing file: ${errno.message}` };
    }
  },

  async checkPermissions(input, context) {
    const danger = checkDangerousPattern(
      "edit",
      input,
      context.workspaceRoot,
      context.allowedDirectories,
    );
    if (danger.dangerous) {
      return { allowed: false, reason: danger.reason! };
    }
    return { allowed: true };
  },
});
