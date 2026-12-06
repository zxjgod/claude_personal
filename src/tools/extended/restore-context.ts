// ============================================================
// RestoreContext Tool — recover evicted tool-result content (F2)
// ============================================================
// The context pipeline trims/evicts old tool results when the window is over
// budget (layers 2/3 of context-pipeline.ts). Every trimmed original is
// stashed in the loop's CollapseStore keyed by tool_call_id. The session may
// also retain a workspace archive for later processes. The tool returns a
// page of the original as this call's result without rewriting history.
// ============================================================

import { z } from "zod";
import {
  collectToolResultArchives,
  hasFullToolResult,
  repeatedToolResultIds,
} from "../../context-pipeline.js";
import { isPendingToolResult } from "../../types.js";
import { buildTool } from "../registry.js";
import { readToolResultArchive } from "../truncation.js";

/** Cap per restore so one recovery can't re-blow the context window. */
const MAX_RESTORE_CHARS = 50_000;

const RestoreContextSchema = z.strictObject({
  tool_call_id: z
    .string()
    .min(1)
    .describe(
      "The tool_call_id of the result to page, from the tool call, preview, or archive index",
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Zero-based UTF-16 character offset; use the next offset from the previous page"),
});

function splitsSurrogatePair(text: string, index: number): boolean {
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

export const RestoreContextTool = buildTool({
  name: "RestoreContext",
  description:
    "Recover a page of an original tool result from the session's context history or archives",
  promptDescription:
    "Recover the exact earlier output of a tool using its tool_call_id. This includes results shown as a shortened preview. " +
    "For long results, pass the next character offset supplied in the result.",
  schema: RestoreContextSchema,
  isReadOnly: true,
  requiresApproval: false,
  isConcurrencySafe: true,
  // The tool already paginates. Adapter truncation would cut out part of a page.
  maxResultSizeChars: Number.POSITIVE_INFINITY,

  async call(input, context) {
    const store = context.collapseStore;
    const messages = context.getParentMessages?.() ?? [];
    const archives = collectToolResultArchives(messages).filter(
      (entry) => entry.toolCallId === input.tool_call_id,
    );
    if (archives.length > 1 || repeatedToolResultIds(messages).has(input.tool_call_id))
      return {
        content: "",
        error: `Multiple results share tool_call_id "${input.tool_call_id}". Use the corresponding path from the archive index if available.`,
      };
    const result = messages.find(
      (message) => message.role === "tool" && message.tool_call_id === input.tool_call_id,
    );
    if (result?.role === "tool" && isPendingToolResult(result))
      return {
        content: "",
        error: `No completed result is available for tool_call_id "${input.tool_call_id}".`,
      };
    const offset = input.offset ?? 0;
    const start = Math.max(0, offset - 1);
    const end = offset + MAX_RESTORE_CHARS + 1;
    const cached = store?.restore(input.tool_call_id);
    const original =
      result?.role === "tool" && hasFullToolResult(result.content)
        ? result.content
        : cached !== undefined && hasFullToolResult(cached)
          ? cached
          : undefined;
    let page: { content: string; total: number } | undefined;
    if (original !== undefined) {
      page = { content: original.slice(start, end), total: original.length };
    } else {
      const archive = archives[0];
      if (archive) {
        page = await readToolResultArchive(
          archive.path,
          context.workspaceRoot,
          start,
          end,
          context.abortSignal,
        );
        if (!page)
          return {
            content: "",
            error: `Archive unavailable for tool_call_id "${input.tool_call_id}".`,
          };
      }
    }

    if (!page) {
      if (!store && !result)
        return { content: "", error: "No recoverable content store in this context." };
      return {
        content: "",
        error:
          `Nothing stashed for tool_call_id "${input.tool_call_id}". ` +
          `No complete result is available in the current transcript or archives; ` +
          `${store?.size ?? 0} item(s) are currently stashed (ids are named in their stubs).`,
      };
    }

    const { content, total } = page;
    if (offset !== 0 && offset >= total) {
      return {
        content: "",
        error: `Offset ${offset} is beyond the restored content length (${total} chars).`,
      };
    }
    const pageOffset = offset - start;
    if (splitsSurrogatePair(content, pageOffset)) {
      return { content: "", error: `Offset ${offset} splits a character; start at ${offset - 1}.` };
    }
    const pageLimit = pageOffset + MAX_RESTORE_CHARS;
    const slice = content.slice(
      pageOffset,
      pageLimit - Number(splitsSurrogatePair(content, pageLimit)),
    );
    const nextOffset = offset + slice.length;
    const truncated =
      nextOffset < total
        ? `\n[... restored ${slice.length} of ${total} chars — call again with offset ${nextOffset} for the rest ...]`
        : "";
    return {
      content: `[Restored original for ${input.tool_call_id} — ${total} chars]\n${slice}${truncated}`,
      metadata: { summary: `Restored ${slice.length} of ${total} chars` },
    };
  },
});
