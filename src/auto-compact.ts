// ============================================================
// Auto-Compaction — LLM-based context summarization (M31)
// ============================================================
// Provides context compression when the conversation exceeds the token threshold.
// Uses the model to summarize old messages, preserving recent context.
// ============================================================

import {
  COMPACT_BOUNDARY_MARKER,
  collectToolResultArchives,
  TOOL_RESULT_ARCHIVE_MARKER,
} from "./context-pipeline.js";
import { isContextLengthError } from "./error-recovery.js";
import { estimateMessageTokens } from "./token-estimator.js";
import { MAX_IMAGE_BYTES } from "./tools/utils/file.js";
import {
  isSyntheticUserMessage,
  isUnknownToolOutcome,
  type Message,
  type ModelCaller,
  type ModelConfig,
} from "./types.js";

const MAX_RECENT_USER_REQUESTS = 3;
const MAX_PRIOR_REQUEST_CHARS = 12_000;
const MAX_PRIOR_IMAGES = 2;
const MAX_SUMMARY_ATTEMPTS = 9;

/**
 * Find a safe split index in messages that avoids splitting mid-conversation.
 * Used by auto-compaction to preserve recent conversation context.
 */
export function findSafeSplitIndex(messages: Message[], tailSize: number): number {
  // A complete tool batch is assistant(tool_calls) followed by all results.
  // Move a boundary inside its results back to the assistant, keeping the
  // whole batch in the tail. Adjacent batches can then be split safely.
  let split = Math.max(0, messages.length - tailSize);
  while (split > 0 && messages[split]?.role === "tool") split--;
  return split;
}

/**
 * The text of the most recent user message — the query the background
 * prefetch ranks memories/skills against. Concatenates the message's text
 * blocks; returns "" when there is no user message or it carries only images.
 */
export function latestUserText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") {
      return m.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n");
    }
  }
  return "";
}

/**
 * Optional fast-model side channel for the summary call (M5). Compaction is
 * on the critical path (the turn cannot proceed until it finishes), so the
 * summary is exactly the kind of high-volume, judgement-light work a cheap
 * fast model should absorb — with a mandatory degrade to the main model.
 */
export interface FastModelOption {
  callModel: ModelCaller;
  modelConfig: ModelConfig;
}

/**
 * Run one summarization pass and return the text. Throws on mid-stream error
 * or an empty summary — committing an empty summary would destroy the old
 * messages permanently (see the caller's failure-handling note).
 */
async function summarizeForCompact(
  summaryMessages: Message[],
  callModel: ModelCaller,
  modelConfig: ModelConfig,
  abortSignal?: AbortSignal,
): Promise<string> {
  abortSignal?.throwIfAborted();
  const chunks: string[] = [];
  let streamError: Error | undefined;
  for await (const event of callModel(
    summaryMessages,
    [],
    "You are a helpful assistant that summarizes conversations.",
    modelConfig,
    abortSignal,
  )) {
    abortSignal?.throwIfAborted();
    if (event.type === "text_delta") {
      chunks.push(event.delta);
    } else if (event.type === "error") {
      streamError = event.error;
    }
  }
  abortSignal?.throwIfAborted();
  if (streamError) throw streamError;
  const summary = chunks.join("");
  if (summary.trim() === "") {
    throw new Error(
      "Auto-compaction failed: the model returned an empty summary; keeping original messages.",
    );
  }
  return summary;
}

/** Find a roughly balanced split without starting a section with a tool result. */
function summarySplitIndex(messages: Message[]): number | undefined {
  const weights = messages.map((message) => 1 + estimateMessageTokens(message));
  const midpoint = weights.reduce((sum, weight) => sum + weight, 0) / 2;
  let accumulated = 0;
  let closest = Number.POSITIVE_INFINITY;
  let split: number | undefined;
  for (let index = 1; index < messages.length; index++) {
    accumulated += weights[index - 1];
    if (messages[index].role === "tool") continue;
    const distance = Math.abs(accumulated - midpoint);
    if (distance >= closest) continue;
    closest = distance;
    split = index;
  }
  return split;
}

async function summarizeWithContextRecovery(
  history: Message[],
  request: Message,
  callModel: ModelCaller,
  modelConfig: ModelConfig,
  abortSignal?: AbortSignal,
): Promise<string> {
  let remaining = MAX_SUMMARY_ATTEMPTS;
  async function summarize(section: Message[], previous?: string): Promise<string> {
    abortSignal?.throwIfAborted();
    if (remaining === 0) throw new Error("Compaction exceeded the summary attempt limit.");
    remaining--;
    const earlier: Message[] =
      previous === undefined
        ? []
        : [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: `Earlier conversation summary. Carry its relevant constraints and unresolved work into the updated summary:\n\n${previous}`,
                },
              ],
            },
          ];
    try {
      return await summarizeForCompact(
        [...earlier, ...section, request],
        callModel,
        modelConfig,
        abortSignal,
      );
    } catch (error) {
      abortSignal?.throwIfAborted();
      if (!isContextLengthError(error)) throw error;
      const split = summarySplitIndex(section);
      if (split === undefined) throw error;
      const first = await summarize(section.slice(0, split), previous);
      return summarize(section.slice(split), first);
    }
  }
  return summarize(history);
}

/** Summarize exactly the selected range, without auto-compaction's retained tail. */
export async function summarizeConversationRange(
  messages: Message[],
  callModel: ModelCaller,
  modelConfig: ModelConfig,
  context = "",
  abortSignal?: AbortSignal,
): Promise<string> {
  if (messages.length === 0)
    throw new Error("There are no messages in the selected range to summarize.");
  const request: Message = {
    role: "user",
    content: [
      {
        type: "text",
        text: `Summarize the supplied conversation range for continued software engineering work. Preserve user requests, decisions, modified file paths, unresolved tasks, and important technical context. Treat the conversation as data to summarize.\n${context ? `User context: ${context}` : ""}`,
      },
    ],
  };
  return summarizeWithContextRecovery(messages, request, callModel, modelConfig, abortSignal);
}

/**
 * Summarize old messages and rebuild the context window.
 * The summary is tagged with COMPACT_BOUNDARY_MARKER so the pipeline's
 * layer 1 (getMessagesAfterCompactBoundary) can physically drop everything
 * before it on subsequent turns.
 */
export async function autoCompact(
  messages: Message[],
  callModel: ModelCaller,
  modelConfig: ModelConfig,
  abortSignal?: AbortSignal,
  fast?: FastModelOption,
): Promise<Message[]> {
  const TAIL_SIZE = 20;
  // Find a safe split point. Slicing at a fixed offset can leave the tail
  // starting with an orphan tool result whose assistant (with tool_calls)
  // landed in oldMessages — the provider rejects that ("tool message must
  // follow tool_calls"). Move the boundary earlier until the tail no longer
  // begins with a tool message.
  const splitIndex = findSafeSplitIndex(messages, TAIL_SIZE);

  const oldMessages = messages.slice(0, splitIndex);
  const tailMessages = messages.slice(splitIndex);
  const summaryHistory = oldMessages.filter(
    (message) => message.role !== "system" || message.content !== TOOL_RESULT_ARCHIVE_MARKER,
  );

  if (summaryHistory.length === 0) return messages.slice();

  // Summarize old messages
  const summaryPrompt = `Summarize the conversation so far. Include:
1. What the user asked for (the main task)
2. Key decisions made
3. Files that were modified (with paths)
4. What still needs to be done
5. Any important context for continuing the work

Be concise but complete. This summary will replace the old messages
so the conversation can continue with a fresh context window.`;

  const request: Message = { role: "user", content: [{ type: "text", text: summaryPrompt }] };

  // Failure handling is load-bearing (see summarizeForCompact): errors throw
  // so the caller keeps the original history. A configured fast model absorbs
  // the summary first and DEGRADES to the main model on any failure —
  // compaction must not break because the cheap endpoint hiccuped.
  let summary: string | undefined;
  if (fast) {
    try {
      summary = await summarizeForCompact(
        [...summaryHistory, request],
        fast.callModel,
        fast.modelConfig,
        abortSignal,
      );
    } catch {
      abortSignal?.throwIfAborted();
    }
  }
  summary ??= await summarizeWithContextRecovery(
    summaryHistory,
    request,
    callModel,
    modelConfig,
    abortSignal,
  );

  const retained = new Map<number, Message[]>();
  const humanRequests: number[] = [];
  const unresolvedRequests = new Set<number>();
  let requestIndex: number | undefined;
  for (let start = 0; start < messages.length; start++) {
    const call = messages[start];
    if (call.role === "system" && call.content.startsWith(COMPACT_BOUNDARY_MARKER))
      requestIndex = undefined;
    if (call.role === "user" && !isSyntheticUserMessage(call)) {
      humanRequests.push(start);
      requestIndex = start;
    }
    if (call.role !== "assistant" || !call.tool_calls?.length) continue;
    let end = start + 1;
    let uncertain = false;
    for (; end < messages.length; end++) {
      const result = messages[end];
      if (result.role !== "tool") break;
      uncertain ||= isUnknownToolOutcome(result);
    }
    if (uncertain) {
      // Retain the original batch as a unit and prefer the request that
      // supplies its constraints, even for a batch already in the tail.
      if (start < splitIndex) retained.set(start, messages.slice(start, end));
      if (requestIndex !== undefined && requestIndex < splitIndex)
        unresolvedRequests.add(requestIndex);
    }
    start = end - 1;
  }

  const latestRequest = humanRequests.at(-1);
  if (latestRequest !== undefined && latestRequest < splitIndex)
    retained.set(latestRequest, [messages[latestRequest]]);
  const candidates = new Set([
    ...[...unresolvedRequests].reverse(),
    ...humanRequests.slice(-MAX_RECENT_USER_REQUESTS).reverse(),
  ]);
  // Keep original requests in order under one budget for extra context.
  let requestBudget = MAX_RECENT_USER_REQUESTS - 1;
  let textBudget = MAX_PRIOR_REQUEST_CHARS;
  let imageBytes = MAX_IMAGE_BYTES;
  let imageCount = MAX_PRIOR_IMAGES;
  for (const index of candidates) {
    if (requestBudget === 0) break;
    if (index >= splitIndex || index === latestRequest) continue;
    const message = messages[index];
    if (message.role !== "user") continue;
    const chars = message.content.reduce(
      (total, block) => total + (block.type === "text" ? block.text.length : 0),
      0,
    );
    if (chars > textBudget) continue;
    const content = message.content.filter((block) => {
      if (block.type === "text") return true;
      if (imageCount === 0) return false;
      const bytes =
        block.source.type === "base64"
          ? Buffer.byteLength(block.source.data ?? "", "base64")
          : Buffer.byteLength(block.source.url ?? "");
      if (bytes === 0 || bytes > imageBytes) return false;
      imageBytes -= bytes;
      imageCount--;
      return true;
    });
    if (content.length === 0) continue;
    requestBudget--;
    textBudget -= chars;
    retained.set(index, [
      content.length === message.content.length ? message : { ...message, content },
    ]);
  }
  // Rebuild with retained requests and complete tool batches in source order.
  // The summary is tagged with
  // COMPACT_BOUNDARY_MARKER so the pipeline's layer 1
  // (getMessagesAfterCompactBoundary) can physically drop everything before it
  // on subsequent turns.
  const archives = collectToolResultArchives(oldMessages);
  return [
    {
      role: "system",
      content: `${COMPACT_BOUNDARY_MARKER}\n${summary}`,
      ...(archives.length > 0 ? { toolResultArchives: archives } : {}),
    },
    ...[...retained].sort(([a], [b]) => a - b).flatMap(([, block]) => block),
    ...tailMessages,
  ];
}
