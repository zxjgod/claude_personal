import { BashTool } from "../tools/core/bash.js";
import { PowerShellTool } from "../tools/core/powershell.js";
import { canonicalToolKey, resolveTool } from "../tools/utils/official-names.js";
import {
  isPendingToolResult,
  type Message,
  type Tool,
  type ToolExecutionResult,
} from "../types.js";

/** Read the tool's settled status after output hooks, never the program's stdout. */
export function foregroundExitCode(result: ToolExecutionResult, tools: Tool[]): number | undefined {
  const metadata = result.result?.metadata;
  if (
    typeof metadata?.exitCode !== "number" ||
    metadata.jobId ||
    metadata.timedOut ||
    metadata.aborted ||
    result.result?.truncated
  )
    return undefined;
  const tool = resolveTool(result.toolName, tools);
  if (tool !== BashTool && tool !== PowerShellTool) return undefined;
  const code = metadata.exitCode;
  if (!Number.isSafeInteger(code)) return undefined;
  return (result.isError === true) === (code !== 0) ? code : undefined;
}

/** Only look back across paired Read/Glob/Grep batches in this conversation.
 * A new user message, a review instruction, or any other operation ends the hint.
 */
export function recentShellExitCode(messages: Message[]): number | undefined {
  let end = messages.length;
  while (end > 0) {
    let start = end;
    while (start > 0 && messages[start - 1]?.role === "tool") start--;
    const assistant = messages[start - 1];
    const calls = assistant?.role === "assistant" ? assistant.tool_calls : undefined;
    if (start === end || calls?.length !== end - start) return undefined;
    for (let i = start; i < end; i++) {
      const result = messages[i];
      const call = calls[i - start];
      if (
        result?.role !== "tool" ||
        !call ||
        result.tool_call_id !== call.id ||
        isPendingToolResult(result)
      )
        return undefined;
      const name = canonicalToolKey(call.function.name);
      if (start + 1 === end && (name === "bash" || name === "powershell")) {
        const code = result.foregroundExitCode;
        return typeof code === "number" &&
          Number.isSafeInteger(code) &&
          result.isError === (code !== 0)
          ? code
          : undefined;
      }
      if (!["read", "glob", "grep"].includes(name)) return undefined;
    }
    end = start - 1;
  }
  return undefined;
}
