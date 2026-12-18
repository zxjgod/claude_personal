import {
  type CollapseStore,
  collectToolResultArchives,
  MAX_TOOL_RESULT_ARCHIVES,
  prepareCheapLayers,
  TOOL_RESULT_ARCHIVE_MARKER,
} from "../context-pipeline.js";
import { QUERY_DEADLINE_REACHED } from "../delegation-budget.js";
import { modelContextWindow } from "../model-metadata.js";
import { prepareMultimodalMessages } from "../multimodal.js";
import { isOpenCodeGoEndpoint } from "../opencode-go.js";
import { activeSkillModel } from "../scoped-execution.js";
import { annotateSubagentRecovery } from "../subagent-store.js";
import { estimateTokens } from "../token-estimator.js";
import { formatToolResultArchives, spillToolResultPreview } from "../tools/truncation.js";
import type {
  LoopEvent,
  LoopOptions,
  Message,
  ModelCaller,
  ModelConfig,
  Terminal,
  Tool,
  ToolContext,
  ToolResultArchive,
  ToolResultMessage,
} from "../types.js";
import { isPendingToolResult, isToolResultError } from "../types.js";
import { isInterrupt } from "../utils/cancellation.js";
import { annotateWorkflowRecovery } from "../workflow.js";
import { activeWorkspace } from "../worktrees.js";
import { type LoopState, terminal } from "./loop-state.js";

/** Per-query view of archived tool output. Previews live only in provider requests. */
export function createModelView(messages: Message[], callModel: ModelCaller, options: LoopOptions) {
  const { toolContext, queryDeadlineAt } = options;
  const deadlineElapsed = () => queryDeadlineAt !== undefined && Date.now() >= queryDeadlineAt;
  // Provider SDKs can throw before yielding their first event (HTTP 429/5xx,
  // stream setup failures). Normalize those throws into the same error event
  // path used by adapters that report failures mid-stream.
  // Skill activation resolves in THIS loop's scope (ToolContext.skillScopeId)
  // so parallel sub-agent loops cannot cross-contaminate (see scoped-execution).
  const skillSession = toolContext?.sessionId ?? "default";
  const skillScope = toolContext?.skillScopeId;
  let toolResultPreviews: WeakMap<Message, Message> | undefined;
  const safeCallModel: ModelCaller = async function* (...args) {
    try {
      if (deadlineElapsed()) throw new Error(QUERY_DEADLINE_REACHED);
      const root = toolContext?.workspaceRoot ?? process.cwd();
      const active = activeWorkspace(toolContext?.sessionId ?? "default", root);
      if (active !== root)
        args[2] += `\n\n[ACTIVE WORKSPACE]\nWorking directory: ${active}\nResolve file and shell operations relative to this directory. Session storage remains at its original location.`;
      args[3] = activeSkillModel(skillSession, args[3], skillScope);
      const archiveEntries = collectToolResultArchives(args[0]);
      if (toolResultPreviews || archiveEntries.length)
        args[0] = args[0].flatMap((message) =>
          message.role === "system" && message.content === TOOL_RESULT_ARCHIVE_MARKER
            ? []
            : [toolResultPreviews?.get(message) ?? message],
        );
      if (archiveEntries.length) {
        const instructions: string[] = [];
        if (args[1].some((tool) => tool.name === "read"))
          instructions.push(
            "Use Read with offset and limit to inspect an archived tool result when needed.",
          );
        if (args[1].some((tool) => tool.name === "RestoreContext"))
          instructions.push(
            "Use RestoreContext with tool_call_id and a character offset for exact pages, including long lines.",
          );
        if (instructions.length) {
          const catalog = formatToolResultArchives(archiveEntries, active);
          if (catalog)
            args[2] += `\n\n${instructions.join("\n")}\n[ARCHIVED TOOL RESULTS]\n${catalog}`;
        }
      }
      if (toolContext?.sessionId) {
        // A worker can have its own conversation even when it inherits the
        // parent's model configuration. Keep concurrent calls independent.
        if (isOpenCodeGoEndpoint(args[3].baseURL)) {
          const id = toolContext.sessionId;
          args[3] = { ...args[3], getSessionId: () => id };
        }
        args[0] = annotateSubagentRecovery(
          active,
          toolContext.sessionId,
          args[0],
          toolContext.legacySubagentRuns,
        );
        if (args[1].some((tool) => tool.name === "workflow"))
          args[0] = annotateWorkflowRecovery(active, toolContext.sessionId, args[0]);
      }
      args[0] = await prepareMultimodalMessages(args[0], args[3], args[4]);
      yield* callModel(...args);
    } catch (error) {
      yield {
        type: "error",
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  };

  function previewOversizedResults(advertisedTools: Tool[]): number {
    if (
      toolContext?.sessionId &&
      toolContext.workspaceRoot &&
      advertisedTools.some((tool) => tool.name === "read" || tool.name === "RestoreContext")
    ) {
      const workspaceRoot = activeWorkspace(toolContext.sessionId, toolContext.workspaceRoot);
      const previews = toolResultPreviews ?? new WeakMap<Message, Message>();
      const recorded = collectToolResultArchives(messages);
      const archives: ToolResultArchive[] = [];
      let changed = 0;
      for (const message of messages) {
        if (message.role !== "tool" || previews.has(message) || isPendingToolResult(message))
          continue;
        const toolName = message.name ?? "tool";
        const archived = spillToolResultPreview(message.content, {
          workspaceRoot,
          sessionId: toolContext.sessionId,
          toolName,
          isError: isToolResultError(message),
          maxChars: 2048,
        });
        if (!archived) continue;
        previews.set(message, { ...message, content: archived.preview });
        if (
          !recorded.some(
            (entry) => entry.toolCallId === message.tool_call_id && entry.path === archived.path,
          )
        )
          archives.push({
            toolCallId: message.tool_call_id,
            toolName,
            path: archived.path,
          });
        changed++;
      }
      if (changed > 0) {
        toolResultPreviews = previews;
        if (archives.length)
          messages.push({
            role: "system",
            content: TOOL_RESULT_ARCHIVE_MARKER,
            toolResultArchives: archives.slice(-MAX_TOOL_RESULT_ARCHIVES),
          });

        return changed;
      }
    }
    return 0;
  }
  return { safeCallModel, previewOversizedResults };
}
/**
 * Estimate the prepared context's token count (M31).
 */
function estimateContextTokens(messages: Message[], baseline: LoopState["usageBaseline"]): number {
  if (!baseline) return estimateTokens(messages);
  // Cheap compaction replaces messages without changing the array length.
  // Reprice only the changed suffix, retaining provider-reported overhead
  // (system, tool definitions and the untouched prefix).
  let common = 0;
  while (common < baseline.prefix.length && baseline.prefix[common] === messages[common]) common++;
  const retained = Math.max(
    0,
    baseline.promptTokens - estimateTokens(baseline.prefix.slice(common)),
  );
  return retained + estimateTokens(messages.slice(common));
}

interface PrepareContext {
  messages: Message[];
  modelConfig: ModelConfig;
  tools: Tool[];
  options: LoopOptions;
  baseContext: ToolContext;
  state: LoopState;
  collapseStore: CollapseStore;
  compactHistory: () => Promise<Message[]>;
}

/** Recompute thresholds on every attempt, including after switching models. */
export async function* prepareTurnContext({
  messages,
  modelConfig,
  tools,
  options,
  baseContext,
  state,
  collapseStore,
  compactHistory,
}: PrepareContext): AsyncGenerator<
  LoopEvent,
  Terminal | { state: LoopState; modelView: (msgs: Message[]) => Message[] }
> {
  const {
    toolContext,
    abortSignal,
    autoCompactThreshold: autoCompactThresholdOpt,
    contextHardLimit: contextHardLimitOpt,
  } = options;
  const skillSession = toolContext?.sessionId ?? "default";
  const skillScope = toolContext?.skillScopeId;

  const deriveThresholds = (model: string | undefined): { threshold: number; hard: number } => {
    const w = modelContextWindow(model);
    return {
      threshold: autoCompactThresholdOpt ?? (w !== null ? Math.floor(w * 0.85) : 150_000),
      hard: contextHardLimitOpt ?? w ?? 200_000,
    };
  };
  const { threshold: autoCompactThreshold, hard: contextHardLimit } = deriveThresholds(
    modelConfig.model,
  );

  // Keep the caller-owned array identity stable. The CLI autosaves this array
  // while the loop runs; replacing it after compaction would leave persistence
  // pointing at the pre-compaction history forever.
  const replaceMessages = (next: Message[]): void => {
    if (next !== messages) messages.splice(0, messages.length, ...next);
  };

  // === STEP 1: Context preparation pipeline (M31, kernel §6) ===
  // Retain original user messages for checkpoints, rewind and fallback.
  // The provider, context estimator and budget share cached conversions.
  let rendered: Message[];
  try {
    rendered = await prepareMultimodalMessages(
      messages,
      activeSkillModel(skillSession, modelConfig, skillScope),
      abortSignal,
    );
  } catch (error) {
    if (!abortSignal?.aborted) throw error;
    yield { type: "aborted", reason: abortSignal.reason };
    return terminal(state, isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming");
  }
  const converted = new Map<Message, Message>();
  rendered.forEach((item, i) => {
    const source = messages[i];
    if (source && source !== item) converted.set(source, item);
  });
  const modelView = (msgs: Message[]) =>
    converted.size ? msgs.map((m) => converted.get(m) ?? m) : msgs;
  const estTokens = (msgs: Message[]): number =>
    estimateContextTokens(modelView(msgs), state.usageBaseline);
  const collapsed = new Set<ToolResultMessage>();
  const archiveCompactedResults =
    options.archiveCompactedResults !== false &&
    toolContext?.sessionId !== undefined &&
    toolContext.workspaceRoot !== undefined &&
    tools.some((tool) => tool.name === "read" || tool.name === "RestoreContext");
  const prepared = prepareCheapLayers(messages, {
    estimateTokens: estTokens,
    threshold: autoCompactThreshold,
    store: collapseStore,
    onCollapse: archiveCompactedResults ? (message) => collapsed.add(message) : undefined,
  });
  if (prepared.messages !== messages) {
    replaceMessages(prepared.messages);
    if (collapsed.size > 0) {
      const workspaceRoot = activeWorkspace(baseContext.sessionId, baseContext.workspaceRoot);
      const archives = [...collapsed].slice(-MAX_TOOL_RESULT_ARCHIVES).flatMap((result) => {
        const toolName = result.name ?? "tool";
        const archive = spillToolResultPreview(result.content, {
          workspaceRoot,
          sessionId: baseContext.sessionId,
          toolName,
          maxChars: 512,
        });
        return archive ? [{ toolCallId: result.tool_call_id, toolName, path: archive.path }] : [];
      });
      if (archives.length)
        messages.push({
          role: "system",
          content: TOOL_RESULT_ARCHIVE_MARKER,
          toolResultArchives: archives,
        });
    }
    state = { ...state, usageBaseline: undefined };
  }
  for (const note of prepared.notes) {
    yield { type: "compacted", summary: note };
  }

  if (prepared.needsAutoCompact) {
    await baseContext.hooks
      ?.runEvent?.("PreCompact", {
        session_id: baseContext.sessionId,
        message_count: messages.length,
      })
      .catch(() => {});
    yield { type: "compacting" };
    try {
      const messagesBefore = messages.length;
      replaceMessages(await compactHistory());
      await baseContext.hooks
        ?.runEvent?.("PostCompact", {
          session_id: baseContext.sessionId,
          message_count: messages.length,
        })
        .catch(() => {});
      yield {
        type: "compacted",
        summary: "Context compressed",
        messages: Math.max(0, messagesBefore - messages.length),
      };
      state = { ...state, usageBaseline: undefined };
    } catch (e) {
      // Compaction failure must NOT kill the session or proceed with a
      // half-destroyed history. Keep the original messages and continue: the
      // next model call either still fits (the threshold is conservative) or
      // fails with a context-length error, which routes through the
      // compact_and_retry recovery path below.
      yield { type: "error", error: e };
    }
  } else if (
    autoCompactThreshold === Number.POSITIVE_INFINITY &&
    estTokens(messages) >= contextHardLimit
  ) {
    const err = new Error(
      `Context exceeds the hard limit (${contextHardLimit} tokens) and auto-compaction is disabled. Run /compact.`,
    );
    yield { type: "error", error: err };
    return terminal(state, "blocking_limit", err);
  }

  return { state, modelView };
}
