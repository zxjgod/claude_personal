import { loadRun, type SubagentRunRecord, saveClaimedRun } from "./subagent-store.js";
import type { Message, ToolContext, ToolResult } from "./types.js";
import type { CancellationScope } from "./utils/cancellation.js";

class SubagentCheckpoints {
  failure?: ToolResult;

  constructor(private readonly root: string) {}

  save(run: SubagentRunRecord): ToolResult | undefined {
    // A queued batch save or terminal finally must not replace the last
    // durable snapshot after an earlier write failed.
    if (this.failure) return this.failure;
    try {
      saveClaimedRun(this.root, run);
    } catch (error) {
      const saved = loadRun(this.root, run.sessionId, run.agentId);
      const worktree = run.worktree;
      this.failure = {
        error: error instanceof Error ? error.message : String(error),
        content: [
          saved
            ? `Inspect the workspace and the last saved checkpoint before retrying any operation. Resume with agent id: ${run.agentId}.`
            : "No readable sub-agent checkpoint is available. Inspect the workspace before retrying.",
          ...(worktree ? [`Worktree retained: ${worktree.path}\nBranch: ${worktree.branch}`] : []),
        ].join("\n"),
        metadata: {
          incomplete: true,
          ...(saved ? { agentId: run.agentId } : {}),
          ...(worktree
            ? {
                worktreePath: worktree.path,
                worktreeBranch: worktree.branch,
                worktreeRetained: true,
                isolationEnforced: run.isolationEnforced,
              }
            : {}),
        },
      };
    }
    return this.failure;
  }

  toolBatchWriter(run: SubagentRunRecord | undefined, scope: CancellationScope) {
    if (!run) return undefined;
    return async (messages: Message[]) => {
      const failed = this.save({ ...run, messages });
      if (failed) {
        scope.cancel("hard", failed.error);
        throw new Error(failed.error);
      }
    };
  }
}

/** Report terminal save failures after the tool has released its claim and resources. */
export function withSubagentCheckpoints<Input>(
  call: (
    input: Input,
    context: ToolContext,
    checkpoints: SubagentCheckpoints,
  ) => Promise<ToolResult>,
) {
  return async (input: Input, context: ToolContext): Promise<ToolResult> => {
    const checkpoints = new SubagentCheckpoints(context.workspaceRoot);
    try {
      const result = await call(input, context, checkpoints);
      return checkpoints.failure ?? result;
    } catch (error) {
      if (checkpoints.failure) return checkpoints.failure;
      throw error;
    }
  };
}
