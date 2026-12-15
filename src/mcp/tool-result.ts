import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { MAX_IMAGE_INPUT_BYTES, prepareImageInput } from "../image-input.js";
import { audioBlock, MAX_AUDIO_BYTES } from "../media-attachment.js";
import { supportsAudioInput, supportsImageInput } from "../multimodal.js";
import type { ToolContext, ToolResult } from "../types.js";

const MAX_MEDIA_BLOCKS = 8;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const AUDIO_TYPES = new Set(["audio/wav", "audio/mpeg", "audio/mp3"]);

export async function unpackMcpToolResult(
  result: CallToolResult,
  toolName: string,
  context?: ToolContext,
): Promise<ToolResult> {
  const output: ToolResult = { content: "" };
  const parts: string[] = [];
  let mediaCount = 0;
  let remaining = MAX_MEDIA_BYTES;
  for (const block of Array.isArray(result.content) ? result.content : []) {
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block?.type === "image" || block?.type === "audio") {
      if (++mediaCount > MAX_MEDIA_BLOCKS) {
        if (mediaCount === MAX_MEDIA_BLOCKS + 1)
          parts.push(
            `[Additional MCP media omitted: limit of ${MAX_MEDIA_BLOCKS} blocks per result.]`,
          );
        continue;
      }
      const kind = block.type;
      const image = kind === "image";
      if (result.isError) {
        parts.push(`[MCP ${kind} omitted: tool reported an error.]`);
        continue;
      }
      if (
        !(image
          ? supportsImageInput(context?.modelConfig)
          : supportsAudioInput(context?.modelConfig))
      ) {
        parts.push(`[MCP ${kind} omitted: the current model does not accept this input.]`);
        continue;
      }
      context?.abortSignal?.throwIfAborted();
      const type = block.mimeType;
      if (!(image ? IMAGE_TYPES : AUDIO_TYPES).has(type)) {
        parts.push(`[MCP ${kind} omitted: unsupported MIME type.]`);
        continue;
      }
      const { data } = block;
      if (typeof data !== "string" || !data.length || data.length % 4 !== 0) {
        parts.push(`[MCP ${kind} omitted: expected embedded base64 data.]`);
        continue;
      }
      const bytes = (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
      if (bytes > Math.min(remaining, image ? MAX_IMAGE_INPUT_BYTES : MAX_AUDIO_BYTES)) {
        parts.push(`[MCP ${kind} omitted: media size limit exceeded.]`);
        continue;
      }
      // Charge attempted input before decoding so corrupt blocks cannot repeatedly consume the budget.
      remaining -= bytes;
      const raw = Buffer.from(data, "base64");
      if (raw.length !== bytes || raw.toString("base64") !== data) {
        parts.push(`[MCP ${kind} omitted: invalid base64 data.]`);
        continue;
      }
      try {
        const media = image ? await prepareImageInput(raw, type) : audioBlock(raw, type);
        const extra = Math.max(0, Buffer.byteLength(media.source.data ?? "", "base64") - bytes);
        if (extra > remaining) {
          parts.push(`[MCP ${kind} omitted: media size limit exceeded.]`);
          continue;
        }
        remaining -= extra;
        if (media.type === "image") {
          output.images ??= [];
          output.images.push(media);
        } else {
          output.audio ??= [];
          output.audio.push(media);
        }
        parts.push(`[Attached MCP ${kind}: ${media.source.media_type}]`);
      } catch {
        parts.push(`[MCP ${kind} omitted: media is invalid or exceeds processing limits.]`);
      }
      context?.abortSignal?.throwIfAborted();
    } else if (block?.type === "resource") {
      const resource = block.resource;
      parts.push(
        resource && "text" in resource && typeof resource.text === "string"
          ? resource.text
          : "[non-text content: resource]",
      );
    } else if (block) {
      parts.push("[non-text content: unsupported block]");
    }
  }
  if (result.structuredContent != null)
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  const content = parts.join("\n");
  if (result.isError)
    return {
      content,
      error: `MCP tool error (${toolName}): ${content || "tool reported an error"}`,
    };
  if (!Array.isArray(result.content))
    return {
      content: "",
      error: `MCP tool error (${toolName}): malformed tool result (content is not an array)`,
    };
  output.content = content || "(no text output)";
  return output;
}
