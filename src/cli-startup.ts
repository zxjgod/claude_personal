import chalk from "chalk";
import { registerInlineAgents } from "./agents/inlineAgents.js";
import {
  BG_SUBCOMMAND_USAGE,
  BG_SUPERVISOR_NOUN,
  resolveBgStartup,
  resolveJobIdArg,
} from "./bg-startup.js";
import type { CliArgs } from "./cli-args.js";
import { resolveCliCommand } from "./cli-commands.js";
import { parseFromPrFlag, parseInlineAgentsJson, parseSessionAgent } from "./cli-session-flags.js";
import { resolveFastPath } from "./fast-path.js";
import {
  describePullRequest,
  lookupPullRequestSession,
  type PullRequestRef,
  parsePullRequestRef,
} from "./from-pr.js";
import { readSettings } from "./hooks-config.js";
import { PersistenceManager } from "./persistence.js";
import { getSubagentType, listSubagentNames, type SubagentType } from "./subagents.js";
import { resolveTmuxStartup } from "./tmux.js";
import { terminalColors } from "./tui/theme.js";

/** Reject unsupported dispatch modes before creating worktrees or sessions. */
export async function validateStartup(cliArgs: CliArgs, workspaceRoot: string): Promise<boolean> {
  // Official `--tmux`: tmux pane backend for the worktree. Checked BEFORE
  // the worktree is created because official serves this flag from a fast
  // path that runs ahead of commander entirely, so on Windows a rejected
  // `--tmux` never touches the filesystem. This project has no tmux pane
  // backend, so every reachable outcome is a failure — which makes
  // failing loudly the only honest option.
  const tmuxDecision = await resolveTmuxStartup(process.argv);
  if (tmuxDecision.kind !== "absent") {
    console.error(tmuxDecision.message);
    process.exitCode = 1;
    return false;
  }

  // Official's hidden fast-path: the internal worker entry points, the
  // Remote-Control bridge aliases, and the --cloud / --remote backend flags.
  // These dispatch ahead of the background path in official, so this check
  // runs first; every reachable outcome is a named refusal.
  const fastPathDecision = resolveFastPath(process.argv.slice(2), {
    isTTY: process.stdout.isTTY === true,
  });
  if (fastPathDecision.kind === "reject") {
    console.error(fastPathDecision.message);
    process.exitCode = 1;
    return false;
  }

  // Official `--bg` / `--background` and the six background subcommands it
  // advertises. Placed ahead of the worktree/tmux work on purpose: official's
  // fast path runs before everything else, and a background job must never
  // touch a worktree or a tmux pane on its way to being refused. Same reason
  // it sits below the trust check and nothing else that writes.
  const bgDecision = resolveBgStartup(process.argv.slice(2), {
    settings: readSettings(workspaceRoot),
  });
  if (bgDecision.kind === "reject") {
    console.error(bgDecision.message);
    process.exitCode = 1;
    return false;
  }
  if (bgDecision.kind === "subcommand") {
    const { usage, summary } = BG_SUBCOMMAND_USAGE[bgDecision.name];
    // Reproduce the branches of official's shared id resolver that are
    // reachable without a job store, then refuse with the gap named. `rm`
    // alone drops the agents hint — official's inline resolver does too.
    const resolved = resolveJobIdArg(bgDecision.arg, usage, [], {
      agentsHint: bgDecision.name !== "rm",
    });
    console.error(
      resolved.kind === "id"
        ? `'${bgDecision.name}' is recognised but not implemented in this project: ${usage} needs a ${BG_SUPERVISOR_NOUN} that this CLI does not run. Nothing was touched.`
        : resolved.message,
    );
    if (resolved.kind !== "id") console.error(summary);
    process.exitCode = 1;
    return false;
  }

  // Official's eleven non-background top-level subcommands (auth, doctor,
  // mcp, plugin, update, ...). Commander dispatches these after the
  // pre-commander fast path, so this check sits below the bg block and above
  // everything that builds a session. Each is a named refusal, never a prompt.
  const cliCommandDecision = resolveCliCommand(process.argv.slice(2));
  if (cliCommandDecision.kind === "reject") {
    console.error(cliCommandDecision.message);
    process.exitCode = 1;
    return false;
  }

  // --permission-prompt-tool only exists for headless stream-json sessions;
  // runHeadless validates its value. In the interactive TUI it would be
  // silently dead config — reject instead so the caller knows it did nothing.
  if (cliArgs.permissionPromptTool !== undefined && !cliArgs.print) {
    console.error(
      "--permission-prompt-tool only applies to headless runs (-p/--print with stream-json input and output).",
    );
    process.exitCode = 1;
    return false;
  }
  return true;
}

/** Resolve the PR before the session and checkpoint stores bind to its id. */
export async function resolveLinkedSession(
  cliArgs: CliArgs,
  workspaceRoot: string,
  sessionStorageRoot: string,
) {
  const fromPr = parseFromPrFlag(process.argv);
  if (!fromPr) return { pullRequestSessionId: undefined, pullRequest: undefined };
  if (cliArgs.resume || cliArgs.continue) {
    console.error("--from-pr cannot be combined with --resume or --continue.");
    process.exitCode = 1;
    return;
  }
  if (fromPr.picker) {
    console.error(
      "Error: --from-pr without a value opens the official interactive PR picker, which is not implemented. Pass a PR number or URL instead, e.g. --from-pr 42.",
    );
    process.exitCode = 1;
    return;
  }
  try {
    const ref: PullRequestRef = parsePullRequestRef(fromPr.raw);
    const sessions = await new PersistenceManager(sessionStorageRoot).listSessions();
    const lookup = await lookupPullRequestSession(ref, workspaceRoot, sessions);
    const pullRequestSessionId = lookup.kind === "resumed" ? lookup.session.sessionId : undefined;
    const description = describePullRequest(lookup.ref);
    console.log(
      chalk.gray(
        pullRequestSessionId
          ? `--from-pr ${description} → session ${pullRequestSessionId.slice(0, 8)}...`
          : `No session linked to ${description} yet — starting a new one and linking it to that PR.`,
      ),
    );
    return { pullRequestSessionId, pullRequest: lookup.ref };
  } catch (error) {
    // An unresolved PR must never resume an unrelated session.
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
}

export function resolveSessionAgents() {
  const inlineAgentsJson = parseInlineAgentsJson(process.argv);
  const sessionInlineAgents: SubagentType[] = [];
  if (inlineAgentsJson !== undefined) {
    const inline = registerInlineAgents(inlineAgentsJson);
    for (const warning of inline.warnings)
      console.warn(terminalColors.warning(`Warning: ${warning}`));
    if (inline.errors.length > 0) {
      for (const error of inline.errors) console.error(chalk.red(`Error: ${error}`));
      process.exitCode = 1;
      return;
    }
    console.log(chalk.gray(`Session agents: ${inline.agents.map((a) => a.name).join(", ")}`));
    sessionInlineAgents.push(...inline.agents);
  }

  const sessionAgentName = parseSessionAgent(process.argv);
  let agentPersona: { name: string; prompt: string } | undefined;
  if (sessionAgentName) {
    const type = getSubagentType(sessionAgentName);
    if (!type) {
      // A typo that silently fell back to the default persona would look
      // exactly like the flag having worked.
      console.error(
        chalk.red(
          `Unknown --agent "${sessionAgentName}". Available agents: ${listSubagentNames().join(", ")}`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    agentPersona = { name: type.name, prompt: type.systemPrompt };
    console.log(chalk.gray(`Session agent: ${type.name} — ${type.description}`));
  }
  return { sessionInlineAgents, agentPersona };
}
