import {
  DEFAULT_CLASSIFIER_RULES,
  mergeClassifierRules,
  parseClassifierRules,
} from "./classifier-rules.js";
import { createModelCaller } from "./llm-adapter.js";
import { listWorkspaceMemories } from "./memory-extract.js";
import { renderPrefetchAttachment, startPrefetch } from "./prefetch.js";
import { resolveFastModelConfig } from "./provider-profiles.js";
import type { ModelCaller, ModelConfig, PermissionClassifier, PermissionMode } from "./types.js";

export function createSessionModels(
  modelConfig: ModelConfig,
  permissionMode: PermissionMode,
  liveWorkspace: () => string,
) {
  // Dispatch by provider at *call* time, not once at startup. createModelCaller
  // binds Anthropic vs OpenAI-compatible by `provider`; resolving it per call
  // means /model --profile can switch provider
  // families — including to/from Anthropic — without rebuilding the closure.
  // The branch is a cheap function-ref lookup, so per-turn cost is negligible.
  const callModel: ModelCaller = (messages, tools, systemPrompt, cfg, abortSignal) =>
    createModelCaller(cfg)(messages, tools, systemPrompt, cfg, abortSignal);

  // Skill discovery now shares one budget with headless and SDK requests.
  // Keep memory prefetch separate so no second copy of a skill is injected.
  const prefetchMemories = (latestUserText: string): Promise<string | null> =>
    startPrefetch({
      query: latestUserText,
      memories: () => listWorkspaceMemories(liveWorkspace()),
    }).then(renderPrefetchAttachment);

  // M5: optional fast-model side channel (CCR_FAST_MODEL, "provider/model").
  // Resolved lazily per call so /model switches mid-session are
  // picked up. Null when unset — callers then use the main model.
  const getFastModel = (): { callModel: ModelCaller; modelConfig: ModelConfig } | null => {
    const fastConfig = resolveFastModelConfig(modelConfig);
    if (fastConfig && modelConfig.onModelUsage) fastConfig.onModelUsage = modelConfig.onModelUsage;
    if (fastConfig && modelConfig.options?.ccrBudget)
      fastConfig.options = { ...fastConfig.options, ccrBudget: modelConfig.options.ccrBudget };
    return fastConfig
      ? {
          callModel: (m, t, s, c, a) => createModelCaller(c)(m, t, s, c, a),
          modelConfig: fastConfig,
        }
      : null;
  };

  // M36: fast-model digest of a finished tool batch (kernel §9). OFF by default
  // — it fires a concurrent model call per large batch — so enable explicitly
  // with CCR_TOOL_SUMMARY=1. When a fast model is configured (M5) the digest
  // rides it instead of the main model.
  const summarizeToolBatch =
    process.env.CCR_TOOL_SUMMARY === "1"
      ? async (prompt: string): Promise<string | null> => {
          try {
            const fast = getFastModel();
            let text = "";
            for await (const event of (fast?.callModel ?? callModel)(
              [{ role: "user", content: [{ type: "text", text: prompt }] }],
              [],
              "",
              fast?.modelConfig ?? modelConfig,
            )) {
              if (event.type === "text_delta") text += event.delta;
            }
            return text.trim() || null;
          } catch {
            return null;
          }
        }
      : undefined;

  // M15.3: LLM-assisted permission classifier. OFF by default — enable with
  // --llm-perm-classifier or CCR_PERM_CLASSIFIER=1. When enabled, tool calls
  // the regex dangerous-pattern detector already flags get a model-assessed
  // risk hint (or outright block) before the approval prompt. It never relaxes
  // the prompt for ordinary tools, and degrades fail-safe (still prompts with
  // the regex reason) on any API/timeout/unavailable error.
  const llmPermClassifierEnabled =
    process.argv.includes("--llm-perm-classifier") || process.env.CCR_PERM_CLASSIFIER === "1";
  // Auto mode needs the LLM classifier as its background safety check, so
  // starting in auto mode implies the classifier is on. (Switching to auto at
  // runtime without the flag still works — but conservatively denies anything
  // the classifier can't clear, since no classifier is available.)
  // Rule layer for the classifier: sensible defaults + user overrides from
  // CCR_CLASSIFIER_RULES (JSON: {"allow":[...],"soft_deny":[...],"environment":[...]}).
  const classifierRules = mergeClassifierRules(
    DEFAULT_CLASSIFIER_RULES,
    parseClassifierRules(process.env.CCR_CLASSIFIER_RULES) ?? {},
  );
  const permissionClassifier: PermissionClassifier | undefined =
    llmPermClassifierEnabled || permissionMode === "auto"
      ? {
          callModel,
          modelConfig,
          // Bound classifier latency so a slow/hung provider can't stall the
          // approval flow; on timeout we defer to the regex reason.
          timeoutMs: 4000,
          rules: classifierRules,
          // Session-level verdict cache: repeat flagged calls skip the model.
          cache: new Map(),
        }
      : undefined;
  return { callModel, getFastModel, prefetchMemories, summarizeToolBatch, permissionClassifier };
}
