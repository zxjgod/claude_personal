import {
  parseBriefFlag,
  parseIncludeHookEvents,
  parsePromptSuggestions,
} from "./cli-session-flags.js";

export interface CliArgs {
  print: boolean;
  outputFormat: "text" | "json" | "stream-json";
  inputFormat: "text" | "stream-json";
  prompt?: string;
  resume?: string;
  continue: boolean;
  forkSession: boolean;
  sessionId?: string;
  addDirs: string[];
  appendSystemPrompt?: string;
  systemPrompt?: string;
  jsonSchema?: string;
  maxBudgetUsd?: number;
  maxTurns?: number;
  noSessionPersistence: boolean;
  replayUserMessages: boolean;
  includePartialMessages: boolean;
  includeHookEvents: boolean;
  promptSuggestions: boolean;
  brief: boolean;
  permissionPromptTool?: string;
}

function values(argv: string[], names: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const name = names.find((n) => a === n || a.startsWith(`${n}=`));
    if (!name) continue;
    const inline = a.startsWith(`${name}=`);
    const next = argv[i + 1];
    if (!inline && (next === undefined || next.startsWith("-"))) {
      if (name === "--resume" || name === "-r") {
        out.push("");
        continue;
      }
      throw new Error(`${name} requires a value`);
    }
    const v = inline ? a.slice(name.length + 1) : argv[++i];
    if (
      v === "" &&
      ["--max-turns", "--max-budget-usd", "--session-id", "--session", "--resume", "-r"].includes(
        name,
      )
    )
      throw new Error(`${name} requires a value`);
    if (v) out.push(v);
  }
  return out;
}

export function cliOutputOptions(argv: string[]): Pick<CliArgs, "print" | "outputFormat"> {
  const output = values(argv, ["--output-format"])[0];
  return {
    print: argv.includes("-p") || argv.includes("--print"),
    outputFormat: output === "json" || output === "stream-json" ? output : "text",
  };
}

export function parseCliArgs(
  argv: string[],
  hasTty = Boolean(process.stdin.isTTY && process.stdout.isTTY),
): CliArgs {
  const rawTurns = values(argv, ["--max-turns"])[0];
  const turns =
    rawTurns === undefined
      ? undefined
      : ["0", "unlimited", "infinity"].includes(rawTurns.toLowerCase())
        ? Infinity
        : Number(rawTurns);
  if (
    rawTurns !== undefined &&
    turns !== Infinity &&
    (!Number.isInteger(turns) || Number(turns) < 1)
  )
    throw new Error("--max-turns must be a positive integer or unlimited");
  const resume = values(argv, ["--resume", "-r", "--session"]);
  const sessionIds = values(argv, ["--session-id"]);
  if (resume.length > 1 || sessionIds.length > 1)
    throw new Error("Specify each session selector only once.");
  const input = values(argv, ["--input-format"])[0] as CliArgs["inputFormat"] | undefined;
  const printIndex = argv.findIndex((a) => a === "-p" || a === "--print");
  // An empty shell variable must not redirect an automated run to another session.
  if (resume[0] === "" && (printIndex >= 0 || !hasTty))
    throw new Error(
      "--resume requires a session ID in non-interactive mode. Use --continue for the latest session.",
    );
  const printValue =
    printIndex >= 0 && argv[printIndex + 1] && !argv[printIndex + 1]!.startsWith("-")
      ? argv[printIndex + 1]
      : undefined;
  return {
    ...cliOutputOptions(argv),
    inputFormat: input === "stream-json" ? input : "text",
    prompt: values(argv, ["--prompt"])[0] ?? printValue,
    resume: resume[0] || undefined,
    continue: argv.includes("--continue") || argv.includes("-c") || resume[0] === "",
    forkSession: argv.includes("--fork-session"),
    sessionId: sessionIds[0],
    addDirs: values(argv, ["--add-dir"]),
    appendSystemPrompt: values(argv, ["--append-system-prompt"])[0],
    systemPrompt: values(argv, ["--system-prompt"])[0],
    jsonSchema: values(argv, ["--json-schema"])[0],
    maxBudgetUsd:
      values(argv, ["--max-budget-usd"])[0] === undefined
        ? undefined
        : Number(values(argv, ["--max-budget-usd"])[0]),
    maxTurns: turns,
    noSessionPersistence: argv.includes("--no-session-persistence"),
    replayUserMessages: argv.includes("--replay-user-messages"),
    includePartialMessages: argv.includes("--include-partial-messages"),
    includeHookEvents: parseIncludeHookEvents(argv),
    promptSuggestions: parsePromptSuggestions(argv),
    brief: parseBriefFlag(argv),
    permissionPromptTool: values(argv, ["--permission-prompt-tool"])[0],
  };
}
