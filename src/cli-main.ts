// ============================================================
// Claude Code Replica — CLI main flow
// ------------------------------------------------------------
// Loaded by the slim entry cli.ts ONLY after the info flags and the
// fast-path rejects have had their chance to short-circuit. Everything
// heavy (agent loop, provider SDKs, TUI) hangs off this module graph.
//   cli-env.ts      .env loading, info flags, first-run onboarding
//   cli-config.ts   provider config, workspace, permission mode, maxTurns
//   cli-session.ts  persistence / transcript / stats / telemetry, resume
//   cli-tools.ts    ToolRegistry assembly: core tools, skills, MCP
//   cli-startup.ts  early dispatch checks, PR and session agent selection
//   cli-hooks.ts    session hook services, trust and plugin loaders
//   cli-model.ts    model selection, permission classifier and prefetch
//   cli-prompts.ts  trust y/N, permission + structured-question prompts
//   cli-interaction.ts  terminal input and MCP forms
//   cli-repl.ts     line-based REPL: signals, cleanup, turn rendering
// cli-env must be imported first — it performs dotenv loading at module
// evaluation time, before any other module can read process.env.
// ============================================================

import * as fs from "node:fs";
import * as path from "node:path";
import chalk from "chalk";
import { betaWarnings, resolveBetas } from "./api-betas.js";
import { isAxScreenReaderEnabled } from "./ax-screen-reader.js";
import { bindCheckpointSession, setCheckpointWorkspaceRootResolver } from "./checkpoint.js";
import { cliOutputOptions, parseCliArgs, resolveMaxTurns } from "./cli-args.js";
import {
  confirmProjectAllowRules,
  getPermissionMode,
  getPermissionPolicy,
  getWorkspaceRoot,
  loadClaudeMd,
  loadConfig,
} from "./cli-config.js";
import { checkOrCreateEnv, maybeHandleInfoFlags, readPackageVersion } from "./cli-env.js";
import { formatCliError } from "./cli-errors.js";
import { setupSessionHooks } from "./cli-hooks.js";
import { createSessionModels } from "./cli-model.js";
import {
  createInteractiveToolCheckpoint,
  createResumeSession,
  initSession,
} from "./cli-session.js";
import {
  parseBetaTokens,
  parseDebugFlags,
  parseFileSpecTokens,
  parseWorktreeFlag,
} from "./cli-session-flags.js";
import { resolveLinkedSession, resolveSessionAgents, validateStartup } from "./cli-startup.js";
import { reloadWorkspaceExtensions, setupTools, workspaceExtensionRevision } from "./cli-tools.js";
import type { CommandCatalogEntry } from "./commands/types.js";
// commands.js (full slash-command graph) and cli-prompts.js (TUI render
// chain -> markdown -> highlight.js, ~200 files) are deliberately NOT static
// imports: headless `-p` runs return before either is needed, so both are
// dynamic-imported at their interactive-only use sites below.
import { debugLogger } from "./debug-logger.js";
import { formatGitContext, gatherGitContext } from "./git-context.js";
import { releaseSessionGoal, sessionGoal } from "./goal-runtime.js";
import { installHookEventStream, runHeadless, sessionErrorFrame } from "./headless.js";
import { clearHookLifecycleSink } from "./hook-events.js";
import { readSettings, warnUnknownSettings } from "./hooks-config.js";
import { confirmProjectLspConfig, disposePluginLanguageServers } from "./language-servers.js";
import { disposeAllLspClients } from "./lsp.js";
import { initMemoryApproval } from "./memory-approval.js";
import { autoExtractProjectMemories } from "./memory-extract.js";
import { savePersistentAlwaysAllow } from "./permission-policy.js";
import { memoryIndex, memoryProjectRoot } from "./project-memory.js";
import { normalizeFinishReason } from "./session-memory.js";
import { saveBackgroundJobRuntime } from "./session-runtime.js";
import {
  describeFileResult,
  downloadFileResources,
  type FileResourceResult,
  parseFileSpecs,
} from "./startup-files.js";
import { buildSystemPrompt, renderSystemPrompt, renderToolDiscovery } from "./system-prompt.js";
import { discoverTools } from "./tools/discovery.js";
import { loadDurableJobs } from "./tools/extended/cron-shared.js";
import { releaseSessionSchedules } from "./tools/extended/scheduler.js";
import { killOwnedSessionJobs } from "./tools/job-store.js";
import { resetNotifications } from "./tools/notifications.js";
import { detectLanguage } from "./tui/i18n.js";
import { applyTheme, terminalColors } from "./tui/theme.js";
import type { Message, PermissionMode } from "./types.js";
import {
  activeWorkspace,
  createIsolatedWorktree,
  pushWorktree,
  randomWorktreeName,
  type WorktreeInfo,
} from "./worktrees.js";

// --- Main ---

async function main() {
  // Info flags first — print + return before touching config / API key / stdin.
  if (await maybeHandleInfoFlags(process.argv)) return;

  // Official `--debug [filter]` / `--debug-file <path>`. Enabled before any
  // other startup work so the earliest provider/tool decisions are covered.
  // A malformed value must fail here rather than silently log nothing.
  const debugFlags = parseDebugFlags(process.argv);
  if (debugFlags) debugLogger.enable(debugFlags.filter, { file: debugFlags.file });

  // Parsed ONCE here and reused: the worktree/agent gates below need
  // `resume`/`continue` before the session exists, and a second parse of the
  // same argv could only ever disagree with the first.
  const failSession = (error: unknown, id?: string) => {
    process.exitCode = 1;
    const message = formatCliError(error);
    // Invalid output options cannot themselves define an error protocol.
    let output: ReturnType<typeof cliOutputOptions>;
    try {
      output = cliOutputOptions(process.argv);
    } catch {
      console.error(`Error: ${message}`);
      return;
    }
    if (output.print && output.outputFormat !== "text") {
      process.stdout.write(`${JSON.stringify(sessionErrorFrame(message, id))}\n`);
    } else console.error(`Error: ${message}`);
  };
  let cliArgs: ReturnType<typeof parseCliArgs>;
  try {
    cliArgs = parseCliArgs(process.argv);
  } catch (error) {
    return failSession(error);
  }
  if (cliArgs.print) console.log = (...args: unknown[]) => console.error(...args);
  // P0-1: First-run onboarding - guide user to create .env if missing
  if (!cliArgs.print && !(await checkOrCreateEnv())) {
    return;
  }

  const verbose = process.argv.includes("--verbose") || process.env.CCR_VERBOSE === "1";
  const quiet = process.argv.includes("--quiet") || process.env.CCR_QUIET === "1" || !verbose;
  const uiState = {
    showTokens:
      process.argv.includes("--show-tokens") || process.env.SHOW_TOKENS === "1" || verbose,
    verbose,
  };

  if (verbose) {
    console.log("╔══════════════════════════════════════╗");
    console.log(`${(`║   Claude Code Replica — v${readPackageVersion()}`).padEnd(39)}║`);
    console.log("║   Local AI Coding Assistant         ║");
    console.log("╚══════════════════════════════════════╝");
    console.log("");
  }

  // Load configuration
  const previousMaxTurns = process.env.CCR_MAX_TURNS;
  const modelConfig = loadConfig();
  // Trusted settings can supply environment defaults during loadConfig.
  try {
    if (previousMaxTurns !== process.env.CCR_MAX_TURNS) cliArgs.maxTurns = resolveMaxTurns();
  } catch (error) {
    return failSession(error);
  }
  applyTheme(String(modelConfig.options?.theme ?? "dark"));
  // loadConfig sets process.exitCode = 1 and returns {} when LLM_API_KEY is
  // missing. Bail out cleanly here instead of limping on with an empty config
  // (which would otherwise fail deep inside the agent loop). Also makes the
  // no-key path deterministic for the smoke test.
  if (!modelConfig.provider) return;
  // Official `--betas`. Validated here (not at the adapter) so a rejected value
  // is reported once at startup, where the user can see and fix it — official
  // does the same, warning per value before the first request.
  {
    const resolution = resolveBetas(parseBetaTokens(process.argv));
    for (const warning of betaWarnings(resolution)) console.warn(terminalColors.warning(warning));
    if (resolution.allowed.length > 0) {
      modelConfig.options = { ...modelConfig.options, betas: resolution.allowed };
    }
  }
  let workspaceRoot = getWorkspaceRoot();
  // Official `--ax-screen-reader`, resolved ONCE here so the TUI and the
  // startup notice cannot disagree. Read before the worktree swap so the
  // settings it consults are the ones the user actually launched in.
  const axScreenReader = isAxScreenReaderEnabled(readSettings(workspaceRoot));
  const sessionStorageRoot = workspaceRoot;
  setCheckpointWorkspaceRootResolver(() => sessionStorageRoot);

  // Official `-w, --worktree [name]`: run the whole session inside a fresh git
  // worktree. Placed BEFORE the permission mode, settings, trust gate and
  // CLAUDE.md reads on purpose — the point of the flag is that the session
  // behaves as if it were started in that directory.
  //
  // sessionStorageRoot stays on the ORIGINAL checkout: sessions and checkpoints
  // keep living in one place instead of scattering per worktree, and /cd back
  // to the main checkout still finds them.
  if (!(await validateStartup(cliArgs, workspaceRoot))) return;

  const worktreeFlag = parseWorktreeFlag(process.argv);
  let worktreeEntry: WorktreeInfo | undefined;
  if (worktreeFlag) {
    // Official documents these as incompatible. Resuming would replay a history
    // recorded in a different directory, and --continue would pick whichever
    // session was last active, which is not the one the user is looking at.
    if (cliArgs.resume || cliArgs.continue) {
      return failSession("--worktree cannot be combined with --resume or --continue.");
    }
    const requested = worktreeFlag.name ?? randomWorktreeName("ccr");
    try {
      worktreeEntry = await createIsolatedWorktree(workspaceRoot, requested);
    } catch (error) {
      console.error(`Cannot create a worktree named "${requested}": ${String(error)}`);
      process.exitCode = 1;
      return;
    }
    workspaceRoot = worktreeEntry.path;
    console.log(
      chalk.gray(
        `Worktree: ${worktreeEntry.path} (branch ${worktreeEntry.branch}, from ${worktreeEntry.baseCommit.slice(0, 8)})`,
      ),
    );
  }

  let permissionMode = getPermissionMode(workspaceRoot);
  // A3 trust gate: a cloned repo's project allow rules need a one-time
  // fingerprint confirmation BEFORE the policy is assembled (untrusted allow
  // rules are stripped inside getPermissionPolicy).
  const isInteractive = !cliArgs.print && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  await confirmProjectAllowRules(workspaceRoot, { interactive: isInteractive });
  if (!process.argv.includes("--safe-mode") && !process.argv.includes("--bare"))
    await confirmProjectLspConfig(
      workspaceRoot,
      isInteractive
        ? async (description) => {
            console.log(description);
            return (await import("./cli-prompts.js")).askYesNo(
              "Trust these project language server commands? [y/N] ",
            );
          }
        : undefined,
    );
  let permissionPolicy = getPermissionPolicy(workspaceRoot);
  warnUnknownSettings(readSettings(workspaceRoot));
  const permissionModeState = {
    get: () => permissionMode,
    set: (mode: PermissionMode) => {
      permissionMode = mode;
    },
  };
  let claudeMdContent = loadClaudeMd(workspaceRoot);

  if (verbose) {
    console.log(`Provider: ${modelConfig.provider}`);
    console.log(`Model:    ${modelConfig.model}`);
    console.log(`Workspace: ${workspaceRoot}`);
    console.log(`Permission mode: ${permissionMode}`);
    console.log("");
  }

  const linkedSession = await resolveLinkedSession(cliArgs, workspaceRoot, sessionStorageRoot);
  if (!linkedSession) return;
  const { pullRequestSessionId, pullRequest } = linkedSession;

  // --- Persistence / session ---

  const messages: Message[] = [];
  let state: Awaited<ReturnType<typeof initSession>>;
  try {
    state = await initSession({
      workspaceRoot: sessionStorageRoot,
      messages,
      verbose,
      cliArgs,
      pullRequestSessionId,
      pullRequest,
    });
  } catch (error) {
    return failSession(error, cliArgs.resume ?? cliArgs.sessionId ?? pullRequestSessionId);
  }
  const { persistence, session, telemetry } = state;
  // /resume and session rotation change the identity without replacing the model config.
  modelConfig.getSessionId = () => session.id;
  const ownedSessionIds = session.ownedIds ?? new Set([session.id]);
  const persistOwnedBackgroundJobs = () => {
    if (cliArgs.noSessionPersistence) return;
    for (const id of ownedSessionIds) {
      try {
        saveBackgroundJobRuntime(sessionStorageRoot, id);
      } catch (error) {
        console.warn(`Session runtime save failed: ${formatCliError(error)}`);
      }
    }
  };

  // The worktree is pushed onto the session's stack only now that the id
  // exists. Everything below already runs with workspaceRoot = the worktree.
  if (worktreeEntry) pushWorktree(session.id, worktreeEntry);
  const liveWorkspace = () => activeWorkspace(session.id, workspaceRoot);
  const memoryProjects = new Set([memoryProjectRoot(workspaceRoot)]);

  // --- Official `--file <specs...>` — startup file resources ---
  //
  // Runs after initSession (the destination is namespaced by session id) and
  // before the system prompt is built, so the model learns what landed in the
  // same prompt that tells it where to look. Never throws: a gateway without
  // the Files API degrades to per-file errors and the session still starts —
  // the failures are reported AND injected, so the model cannot invent files
  // it does not have.
  const startupFiles: FileResourceResult[] = [];
  {
    const { specs, warnings } = parseFileSpecs(parseFileSpecTokens(process.argv));
    for (const warning of warnings) console.warn(terminalColors.warning(`Warning: ${warning}`));
    if (specs.length > 0) {
      startupFiles.push(
        ...(await downloadFileResources(specs, workspaceRoot, session.id, {
          baseUrl: modelConfig.baseURL ?? "https://api.anthropic.com",
          apiKey: modelConfig.apiKey,
        })),
      );
      for (const result of startupFiles) console.log(chalk.gray(describeFileResult(result)));
    }
  }

  // Hook lifecycle events go on the stream-json output. Installed here, before
  // any hook runs, because official reports SessionStart unconditionally and
  // that hook fires below — long before the print path is entered.
  if (cliArgs.print && cliArgs.outputFormat === "stream-json")
    installHookEventStream(
      (line) => process.stdout.write(line),
      session.id,
      cliArgs.includeHookEvents,
    );

  // --- Tool Setup ---

  let extensionRevision = workspaceExtensionRevision(workspaceRoot);
  const { toolRegistry, mcpManager, tools, reloadPluginMcp } = await setupTools({
    workspaceRoot,
    verbose,
  });
  // Stable array identity: raw input and Ink keep this catalog while /cd
  // replaces its contents from the same live registry used by /help.
  const commandCatalog: CommandCatalogEntry[] = [];
  const refreshCommandCatalog = async () => {
    const { getAvailableCommands } = await import("./commands.js");
    const commands = getAvailableCommands({ reportConflicts: isInteractive });
    commandCatalog.splice(0, commandCatalog.length, ...commands);
  };

  // Register inline agents after plugin discovery to honor explicit overrides.
  const agents = resolveSessionAgents();
  if (!agents) return;
  const { sessionInlineAgents, agentPersona } = agents;

  // --- System Prompt ---

  telemetry.record("session_start", {
    provider: modelConfig.provider,
    model: modelConfig.model,
    tools: toolRegistry.enabledCount,
    mcpServers: mcpManager.serverCount,
    permissionMode,
    permissionPolicy,
  });

  // Mutable session holders read by both the system-prompt builder and the
  // corresponding slash commands (/goal, /output-style). Stored as `{ value }`
  // references so a command and the REPL share the same cell.
  const goalHolder = { value: sessionGoal(session.id)?.objective ?? "" };
  const editorModeHolder = { value: "default" } as { value: "default" | "vim" };
  const outputStyleHolder = { value: "default" };

  // 12.4: a compact git snapshot (branch / dirty files / recent commits) is
  // gathered once at startup and injected into the dynamic suffix. Read-only,
  // best-effort — null in non-git dirs. Mutable so /cd re-gathers it.
  let gitSnapshot = await (async () => {
    const ctx = await gatherGitContext(workspaceRoot);
    return ctx ? formatGitContext(ctx) : undefined;
  })();

  // /cd support: move the session to a new directory mid-conversation. Updates
  // the workspace root + CLAUDE.md + git snapshot; the system-prompt env section
  // recomputes each turn, so it picks up the new root on the next turn.
  // Set once the TUI takes stdin — inside it, askYesNo's cooked readline cannot
  // run, so /cd into a workspace with untrusted allow rules strips them
  // (getPermissionPolicy) instead of prompting.
  let tuiActive = false;
  const refreshExtensionCatalog = async (
    announce: boolean,
    revision = workspaceExtensionRevision(workspaceRoot),
  ) => {
    reloadWorkspaceExtensions(workspaceRoot, { preserveAgents: sessionInlineAgents, announce });
    await refreshCommandCatalog();
    extensionRevision = revision;
  };
  const refreshWorkspaceExtensions = async () => {
    // EnterWorktree/ExitWorktree can change cwd during a model turn. Bring
    // project-scoped settings and extensions up to date before the next input.
    const current = liveWorkspace();
    if (current !== workspaceRoot) {
      if (!(await setWorkspaceRoot(current))) throw new Error(`Workspace unavailable: ${current}`);
      return;
    }
    const revision = workspaceExtensionRevision(workspaceRoot);
    if (revision !== extensionRevision) await refreshExtensionCatalog(false, revision);
  };
  const setWorkspaceRoot = async (next: string): Promise<boolean> => {
    try {
      if (!fs.statSync(next).isDirectory()) return false;
    } catch {
      return false;
    }
    const previousRoot = workspaceRoot;
    if (previousRoot !== next) {
      // Keep notifications in the old scope until the new hook sets are ready.
      const [projectHooks, pluginHooks] = await Promise.all([
        loadProjectHooks(next, false),
        loadPluginHooks(next, false),
      ]);
      workspaceRoot = next;
      hooks.replaceProjectHooks(projectHooks);
      hooks.replacePluginHooks(pluginHooks);
    }
    claudeMdContent = loadClaudeMd(next);
    memoryProjects.add(memoryProjectRoot(next));
    await refreshExtensionCatalog(true);
    // Review fix ("/cd 后沿用旧工作区权限策略"): every security-relevant
    // derivation must be recomputed for the NEW workspace — otherwise the new
    // workspace's deny/ask rules never apply and the OLD workspace's trusted
    // allow rules keep skipping prompts there. The memory-approval gate is
    // equally workspace-scoped (its strict mode can be set per project).
    permissionMode = getPermissionMode(next);
    await confirmProjectAllowRules(next, { interactive: isInteractive && !tuiActive });
    permissionPolicy = getPermissionPolicy(next);
    initMemoryApproval(next);
    if (previousRoot !== next) {
      await Promise.all([disposePluginLanguageServers(previousRoot), reloadPluginMcp(next)]);
    }
    // Re-gather git context in the background (best-effort; may lag a turn).
    gitSnapshot = undefined;
    gatherGitContext(next)
      .then((ctx) => {
        if (workspaceRoot === next) gitSnapshot = ctx ? formatGitContext(ctx) : undefined;
      })
      .catch(() => {});
    return true;
  };

  // Build the full turn system prompt from the live goal + output-style
  // holders. buildSystemPrompt memoizes ALL of its static sections — the
  // output-style block is keyed by style name and the tool-descriptions block
  // by a fingerprint of the enabled tool set (Top10 #10) — so rebuilding each
  // turn is cheap: only the dynamic suffix recomputes, and an MCP tool-set
  // change recomputes just the tools block.
  const buildTurnSystemPrompt = (): string => {
    const base = renderSystemPrompt(
      buildSystemPrompt({
        workspaceRoot: liveWorkspace(),
        // The same user turn may make several model requests. Defer discovery
        // until each request knows its active skill policy and ToolSearch hits.
        tools: [],
        deferToolIndex: true,
        claudeMdContent,
        model: modelConfig.model,
        outputStyle: outputStyleHolder.value,
        gitStatus: gitSnapshot,
        // Only surface an explicit preference when a non-default language is
        // detected; otherwise the output-style's "respond in the user's
        // language" rule already governs.
        languagePreference: detectLanguage() === "zh-CN" ? "Chinese" : undefined,
        // Official `--agent <name>`: persona prepended to the identity block.
        agentPersona,
        // Official `--brief`: the SendUserMessage channel exists this session
        // (the tool is registered in cli-tools.ts under the same flag).
        brief: cliArgs.brief,
        // Official `--file`: startup resources fetched before the first turn.
        startupFiles,
      }),
    );
    const memory = memoryIndex(liveWorkspace());
    const withMemory =
      memory && !process.argv.includes("--safe-mode")
        ? `${base}\n\n[PROJECT MEMORY INDEX]\n${memory}`
        : base;
    return goalHolder.value
      ? `${withMemory}\n\n[SESSION GOAL]\nThe user set this objective for the session. Keep it in view and steer toward it:\n${goalHolder.value}`
      : withMemory;
  };

  const systemPrompt = buildTurnSystemPrompt();

  const { callModel, getFastModel, prefetchMemories, summarizeToolBatch, permissionClassifier } =
    createSessionModels(modelConfig, permissionMode, liveWorkspace);

  const { hooks, unregisterNotificationHook, loadProjectHooks, loadPluginHooks } =
    await setupSessionHooks({
      tools,
      mcpManager,
      modelConfig,
      callModel,
      getFastModel,
      session,
      liveWorkspace,
      sessionStorageRoot,
      messages,
      verbose,
      current: () => ({ workspaceRoot, permissionMode, permissionPolicy }),
    });

  // Official-compatible one-shot/headless mode. It deliberately uses the same
  // agent loop and permission policy as the interactive clients, while never
  // opening an approval prompt (unsafe calls are denied in CI).
  const allowedDirectories = cliArgs.addDirs.map((dir) => path.resolve(workspaceRoot, dir));
  // The line REPL owns its signal-aware shutdown. The other clients
  // release each resource once, even when a provider or renderer throws.
  const finishSession = async () => {
    await hooks
      .runEvent("SessionEnd", { session_id: session.id, workspace_root: workspaceRoot })
      .catch(() => {});
    if (cliArgs.print) clearHookLifecycleSink();
    unregisterNotificationHook();
    try {
      const pendingJobs = await killOwnedSessionJobs(ownedSessionIds, "session exited");
      if (pendingJobs.length)
        console.warn(`Background jobs did not stop: ${pendingJobs.join(", ")}`);
      persistOwnedBackgroundJobs();
    } finally {
      await Promise.all([mcpManager.disconnectAll(), disposeAllLspClients()]);
    }
  };

  if (cliArgs.print) {
    try {
      await runHeadless({
        args: cliArgs,
        input: process.stdin,
        emit: (value) => process.stdout.write(value),
        messages,
        tools,
        callModel,
        config: modelConfig,
        context: {
          workspaceRoot,
          allowedDirectories,
          sessionId: session.id,
          permissionMode,
          get permissionPolicy() {
            return permissionPolicy;
          },
          modelConfig,
        },
        hooks,
        systemPrompt: buildTurnSystemPrompt,
        refreshWorkspaceExtensions,
        assertCurrentHistory: () => persistence.assertCurrentHistory(session.id),
        save: (saved, taskState, signal) =>
          persistence.save(session.id, saved, { taskState, requireLock: true, signal }),
        saveCompaction: (saved, signal) => persistence.saveCompaction(session.id, saved, signal),
      });
    } finally {
      await finishSession();
    }
    return;
  }

  // Account for interactive commands, evaluators and fast-model calls too.
  modelConfig.onModelUsage = state.stats.observer();

  // Keep the terminal input and rendering graph off the headless path.
  await refreshCommandCatalog();
  const { createSessionInput, lineElicitation, tuiElicitation } = await import(
    "./cli-interaction.js"
  );
  const {
    askQuestion,
    readInput,
    close: closeInput,
    inject: injectInput,
  } = createSessionInput(isInteractive, commandCatalog);
  mcpManager.setElicitationHandler(lineElicitation(askQuestion));

  const { createUserPrompters, permissionKey } = await import("./cli-prompts.js");
  const { alwaysAllow, askUser, askUserQuestion, getPendingPromptCount } = createUserPrompters({
    isInteractive,
    askQuestion,
  });

  const resumeSession = createResumeSession({
    persistence,
    session,
    messages,
    onResume: () => {
      goalHolder.value = sessionGoal(session.id)?.objective ?? "";
      mcpManager.clearApprovals();
      // Review fix ("统计状态泄漏"): the resumed session must start its own
      // /cost and /status counters — the shared SessionStats otherwise kept
      // accumulating the previous session's tokens/cost into this one.
      state.stats.reset();
      modelConfig.onModelUsage = state.stats.observer();
    },
  });

  const reloadPlugins = async (name?: string) => {
    await refreshExtensionCatalog(false);
    await Promise.all([
      reloadPluginMcp(workspaceRoot, name),
      loadPluginHooks(workspaceRoot, false).then((registry) => hooks.replacePluginHooks(registry)),
      disposePluginLanguageServers(workspaceRoot, name),
    ]);
  };

  const makeCommandContext = () => ({
    messages,
    modelConfig,
    callModel,
    fastModelFactory: getFastModel,
    workspaceRoot: liveWorkspace(),
    allowedDirectories,
    setWorkspaceRoot,
    reloadPlugins,
    rotateSessionId: () => {
      // /sessions delete --force of the CURRENT session: the deleted id must
      // stop being the save target, or the next auto-save resurrects the file
      // the user just deleted (review fix). Everything bound to the old id is
      // released the same way /resume does — schedules, the goal cell, and
      // (self-review fix) the old session's queued notifications, which would
      // otherwise strand or ride into the fresh session's first prompt.
      releaseSessionSchedules(session.id);
      releaseSessionGoal(session.id);
      resetNotifications(session.id);
      session.id = persistence.generateId();
      goalHolder.value = "";
      bindCheckpointSession(session.id, sessionStorageRoot);
      return session.id;
    },
    sessionId: session.id,
    persistence,
    noSessionPersistence: cliArgs.noSessionPersistence,
    ui: uiState,
    permissions: {
      listAlwaysAllow: () => Array.from(alwaysAllow),
      clearAlwaysAllow: () => {
        alwaysAllow.clear();
        savePersistentAlwaysAllow(alwaysAllow);
      },
    },
    resumeSession,
    stats: state.stats,
    tools: toolRegistry.listSources(),
    permissionMode,
    getPermissionMode: permissionModeState.get,
    setPermissionMode: (mode: string) => permissionModeState.set(mode as PermissionMode),
    systemPrompt: renderToolDiscovery(
      buildTurnSystemPrompt(),
      discoverTools(tools, modelConfig, { permissionPolicy, workspaceRoot: liveWorkspace() }),
    ),
    contextMemoryFiles: claudeMdContent
      ? [{ path: path.join(workspaceRoot, "CLAUDE.md"), content: claudeMdContent }]
      : [],
    mcpServerCount: mcpManager.serverCount,
    mcpManager,
    hooks,
    goal: goalHolder,
    editorMode: editorModeHolder,
    outputStyle: outputStyleHolder,
    permissionPolicy,
    input: isInteractive
      ? {
          askConfirmation: async (question: string): Promise<boolean> => {
            const answer = await askQuestion(question);
            return /^y(es)?$/i.test(answer ?? "");
          },
        }
      : undefined,
  });

  // --- TUI path (9.1, 9.7) ---
  // M41: durable cron jobs registered in a previous run (schedule_cron with
  // durable=true). Loaded before either UI path runs; the firing loop lives
  // in the scheduler (started by the TUI root or the line REPL below).
  {
    const durable = loadDurableJobs(workspaceRoot);
    if (durable.loaded > 0) {
      console.log(
        chalk.gray(
          `Restored ${durable.loaded} durable scheduled job(s)${durable.skipped > 0 ? `, skipped ${durable.skipped} invalid` : ""}`,
        ),
      );
    }
  }

  // On a TTY (and unless --no-tui), run the Ink-based TUI. Non-TTY / piped
  // input, or an explicit opt-out, falls through to the line-based REPL below.
  const tuiDisabled = process.argv.includes("--no-tui") || process.env.CCR_NO_TUI === "1";
  const toolCheckpoint = cliArgs.noSessionPersistence
    ? undefined
    : createInteractiveToolCheckpoint({ persistence, session });
  const extractOnExit = async () => {
    if (toolCheckpoint?.failure || process.env.CCR_AUTO_MEMORY_EXTRACT === "0") return;
    const fast = getFastModel();
    const written = await autoExtractProjectMemories({
      projects: memoryProjects,
      messages,
      callModel: fast?.callModel ?? callModel,
      modelConfig: fast?.modelConfig ?? modelConfig,
    });
    if (written.length > 0) {
      console.log(`Remembered ${written.length} new memor${written.length === 1 ? "y" : "ies"}.`);
    }
  };
  const saveModelContinuation = cliArgs.noSessionPersistence
    ? undefined
    : (snapshot: Message[]) =>
        persistence.save(session.id, snapshot, {
          taskState: "waiting_for_model",
          waitForLock: true,
        });
  // Both interactive paths share limit resolution, checkpoints, tool
  // selection and live policy lookups across /cd and /resume.
  const turnDeps = {
    maxTurns: cliArgs.maxTurns,
    messages,
    tools,
    callModel,
    modelConfig,
    buildTurnSystemPrompt,
    refreshWorkspaceExtensions,
    getWorkspaceRoot: liveWorkspace,
    permissionClassifier,
    permissionPolicy,
    getPermissionPolicy: () => permissionPolicy,
    allowedDirectories,
    prefetch: prefetchMemories,
    summarizeToolBatch,
    fastModelFactory: getFastModel,
    hooks,
    makeCommandContext,
    toolCheckpoint,
    saveModelContinuation,
  };

  if (isInteractive && !tuiDisabled) {
    // Official announces the mode on the TTY only, and not under --print
    // (`if (!M && process.stdout.isTTY && qP())`). Reaching here already means
    // interactive, so the guard collapses to this one line.
    if (axScreenReader) console.log("[Accessible screen reader mode: on]");
    // M25.2: opt-in full-screen layout (alt-screen + in-app scrollback). Default
    // OFF — the proven <Static> native-scrollback path stays the default so
    // there's zero regression for anyone not asking for it.
    //
    // Official `--ax-screen-reader` wins over an explicit --fullscreen: its
    // alternate-screen predicate short-circuits on the flag, so the request is
    // dropped rather than half-honoured. Announced below so the ignored flag
    // is not silent.
    const requestedFullscreen =
      process.argv.includes("--fullscreen") || process.env.CCR_FULLSCREEN === "1";
    const fullscreen = requestedFullscreen && !axScreenReader;
    if (requestedFullscreen && axScreenReader) {
      console.error(
        "Warning: --fullscreen is ignored while screen-reader mode is on (the alternate screen buffer is not used).",
      );
    }
    const { runTui } = await import("./tui/run.js");
    tuiActive = true;
    try {
      await runTui({
        ...turnDeps,
        ownedSessionIds,
        systemPrompt,
        workspaceRoot,
        sessionId: session.id,
        getSessionId: () => session.id,
        permissionMode,
        commands: commandCatalog,
        alwaysAllow,
        permissionKey,
        fullscreen,
        setupElicitation: (store) => mcpManager.setElicitationHandler(tuiElicitation(store)),
        assertCurrentHistory: () => persistence.assertCurrentHistory(session.id),
        // Explicit exit waits for the final save before unmounting the TUI.
        onSave: (taskState, lastTerminalReason) => {
          if (toolCheckpoint?.failure) return;
          return persistence
            .save(session.id, messages, {
              taskState,
              lastTerminalReason: normalizeFinishReason(lastTerminalReason),
              waitForLock: true,
            })
            .catch((err) => {
              console.error("Warning: TUI save failed:", formatCliError(err));
            });
        },
        onScheduledTurnSave: (scheduledInputKey) =>
          persistence.save(session.id, messages, {
            taskState: "waiting_for_model",
            waitForLock: true,
            scheduledInputKey,
          }),
      });
      if (toolCheckpoint?.failure) {
        process.exitCode = 1;
        console.error(formatCliError(toolCheckpoint.failure));
      }
    } finally {
      await finishSession();
    }
    await extractOnExit();
    return;
  }

  // --- Line-based REPL (non-TTY / --no-tui) ---
  // Dynamic import: the REPL pulls the markdown/highlight.js render chain
  // (~200 files); headless runs return above without paying for it.
  const { runRepl } = await import("./cli-repl.js");
  try {
    await runRepl({
      ...turnDeps,
      onJobShutdown: persistOwnedBackgroundJobs,
      permissionModeState,
      mcpManager,
      state,
      askUser,
      askUserQuestion,
      readInput,
      closeInput,
      injectInput,
      getPendingPromptCount,
      isInteractive,
      quiet,
      getShowTokens: () => uiState.showTokens,
    });
  } finally {
    unregisterNotificationHook();
  }

  await extractOnExit();
}

main().catch(async (error) => {
  console.error("Fatal error:", formatCliError(error));
  process.exit(1);
});
