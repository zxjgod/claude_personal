import type { CollapseStore } from "../context-pipeline.js";
import { WorkerBudget } from "../delegation-budget.js";
import {
  activeSkill,
  activeSkillModel,
  activeSkillPolicy,
  scopedHooks,
} from "../scoped-execution.js";
import type { AskUserFn, LoopOptions, Message, ModelConfig, Tool, ToolContext } from "../types.js";

/** Keep skill policy, hooks and parent tools live while a query changes scope. */
export function createToolContext({
  options,
  askUser,
  modelConfig,
  messages,
  effectiveSystemPrompt,
  collapseStore,
  getParentTools,
}: {
  options: LoopOptions;
  askUser: AskUserFn;
  modelConfig: ModelConfig;
  messages: Message[];
  effectiveSystemPrompt: string;
  collapseStore: CollapseStore;
  getParentTools: () => Tool[];
}): ToolContext {
  const { toolContext, hooks = toolContext?.hooks, abortSignal } = options;
  const skillSession = toolContext?.sessionId ?? "default";
  const skillScope = toolContext?.skillScopeId;

  let contextModel = toolContext?.modelConfig ?? modelConfig;

  return {
    workspaceRoot: toolContext?.workspaceRoot ?? process.cwd(),
    allowedDirectories: toolContext?.allowedDirectories,
    sessionId: toolContext?.sessionId ?? "default",
    checkpointSessionId: toolContext?.checkpointSessionId,
    legacySubagentRuns: toolContext?.legacySubagentRuns,
    jobOwnerSessionId: toolContext?.jobOwnerSessionId,
    jobScope: toolContext?.jobScope,
    permissionMode: toolContext?.getPermissionMode?.() ?? toolContext?.permissionMode ?? "default",
    readOnly: toolContext?.readOnly,
    getPermissionMode: toolContext?.getPermissionMode,
    setPermissionMode: toolContext?.setPermissionMode,
    get modelConfig() {
      return activeSkillModel(skillSession, contextModel, skillScope);
    },
    set modelConfig(value) {
      if (value) contextModel = value;
    },
    onSubAgentProgress: toolContext?.onSubAgentProgress,
    agentBudget: toolContext?.agentBudget ?? new WorkerBudget(),
    askUserQuestion: toolContext?.askUserQuestion,
    // Without this passthrough the ExitPlanMode tool sees no approval channel
    // and silently degrades to a non-interactive mode switch — the plan
    // approval overlay never opens and the user never gets a say.
    requestPlanApproval: toolContext?.requestPlanApproval,
    permissionClassifier: toolContext?.permissionClassifier,
    get hooks() {
      return scopedHooks(
        hooks,
        activeSkill(skillSession, skillScope)?.hooks,
        skillSession,
        toolContext?.workspaceRoot ?? process.cwd(),
      );
    },
    get permissionPolicy() {
      return activeSkillPolicy(skillSession, toolContext?.permissionPolicy, skillScope);
    },
    askUser: toolContext?.askUser ?? askUser,
    abortSignal,
    subagentRootSignal: toolContext?.subagentRootSignal ?? abortSignal,
    getParentMessages: () => messages.slice(),
    parentSystemPrompt: effectiveSystemPrompt,
    subagentDepth: toolContext?.subagentDepth,
    interactiveSubagents: toolContext?.interactiveSubagents,
    subagentExecution: toolContext?.subagentExecution,
    subagentFork: toolContext?.subagentFork,
    allowedSubagentTypes: toolContext?.allowedSubagentTypes,
    getParentTools,
    collapseStore,
  };
}
