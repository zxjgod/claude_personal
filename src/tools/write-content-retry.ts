import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  isPendingToolResult,
  type ToolCall,
  type ToolContext,
  type ToolExecutionResult,
  type ToolResultMessage,
} from "../types.js";
import { canonicalToolKey } from "./utils/official-names.js";

function scope(context: ToolContext) {
  return {
    ownerSessionId: context.jobScope?.length
      ? (context.jobOwnerSessionId ?? context.sessionId)
      : context.sessionId,
    scope: context.jobScope ?? [],
    workspaceRoot: resolve(context.workspaceRoot),
  };
}

function bodyDigest(id: string, body: string, result: string) {
  return createHash("sha256")
    .update(JSON.stringify([id, body, result]))
    .digest("hex");
}

function hasOnlyContent(input: unknown): input is { content: string } {
  return (
    typeof input === "object" &&
    input !== null &&
    Object.keys(input).length === 1 &&
    Object.hasOwn(input, "content") &&
    typeof (input as { content: unknown }).content === "string"
  );
}

export function reusableWriteBody(
  id: string,
  input: unknown,
  context: ToolContext,
  error: string,
): ToolExecutionResult | undefined {
  if (!context.getParentMessages || context.incompleteToolTurn || !hasOnlyContent(input))
    return undefined;
  const formatted = `${error}. Retry Write with file_path and "content_from_tool_use_id": ${JSON.stringify(id)} instead of content.`;
  return {
    toolName: "write",
    error: formatted,
    formatted,
    isError: true,
    writeContentRetry: {
      ...scope(context),
      digest: bodyDigest(id, input.content, `<tool_use_error>${formatted}</tool_use_error>`),
    },
  };
}

function argumentsOf(call: ToolCall): Record<string, unknown> | undefined {
  try {
    return JSON.parse(call.function.arguments) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Only this loop's transcript is consulted, including when restored from a checkpoint. */
export function expandWriteBody(
  callId: string,
  input: Record<string, unknown>,
  context: ToolContext,
): Record<string, unknown> {
  if (!input || !Object.hasOwn(input, "content_from_tool_use_id")) return input;
  const { content_from_tool_use_id: id, ...rest } = input;
  if (Object.hasOwn(rest, "content"))
    throw new Error("Specify exactly one of content or content_from_tool_use_id.");
  if (typeof id !== "string" || !id.trim() || id === callId || context.incompleteToolTurn)
    throw new Error("Invalid or incomplete Write content reference. Send the complete content.");

  const history = context.getParentMessages?.() ?? [];
  let source: ToolCall | undefined;
  let sourceIndex = -1;
  let currentIndex = history.length;
  const earlierRetries: Array<{ id: string; index: number }> = [];
  const seenCalls = new Set<string>();
  const duplicateCalls = new Set<string>();
  const results = new Map<string, { message: ToolResultMessage; index: number } | null>();
  for (const [index, message] of history.entries()) {
    if (message.role === "tool") {
      // A repeated result ID cannot establish which invocation completed.
      results.set(
        message.tool_call_id,
        results.has(message.tool_call_id) ? null : { message, index },
      );
    } else if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        if (seenCalls.has(call.id)) duplicateCalls.add(call.id);
        seenCalls.add(call.id);
        if (call.id === id) {
          if (source)
            throw new Error("Ambiguous Write content reference. Send the complete content.");
          source = call;
          sourceIndex = index;
        } else if (call.id === callId) {
          currentIndex = index;
        } else if (
          source &&
          currentIndex === history.length &&
          canonicalToolKey(call.function.name) === "write" &&
          argumentsOf(call)?.content_from_tool_use_id === id
        ) {
          earlierRetries.push({ id: call.id, index });
        }
      }
    }
  }
  const result = results.get(id);
  const origin = result?.message.writeContentRetry;
  const owner = scope(context);
  const original = source && argumentsOf(source);
  if (
    !source ||
    canonicalToolKey(source.function.name) !== "write" ||
    duplicateCalls.has(callId) ||
    !result ||
    canonicalToolKey(result.message.name ?? "") !== "write" ||
    sourceIndex >= result.index ||
    result.index >= currentIndex ||
    isPendingToolResult(result.message) ||
    !origin ||
    owner.ownerSessionId !== origin.ownerSessionId ||
    owner.workspaceRoot !== origin.workspaceRoot ||
    !Array.isArray(origin.scope) ||
    owner.scope.length !== origin.scope.length ||
    !owner.scope.every((part, index) => part === origin.scope[index]) ||
    !hasOnlyContent(original) ||
    bodyDigest(id, original.content, result.message.content) !== origin.digest
  ) {
    throw new Error(
      "No verified missing-path Write body for this reference in the current session. Send the complete content.",
    );
  }
  for (const retry of earlierRetries) {
    const previous = results.get(retry.id);
    if (
      !previous ||
      duplicateCalls.has(retry.id) ||
      previous.index <= retry.index ||
      previous.index >= currentIndex ||
      isPendingToolResult(previous.message)
    )
      throw new Error(
        "A previous Write using this body has an unconfirmed outcome. Inspect the file before retrying.",
      );
  }
  return { ...rest, content: original.content };
}
