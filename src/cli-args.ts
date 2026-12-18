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
    const a = argv[i];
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
      [
        "--input-format",
        "--output-format",
        "--max-turns",
        "--max-budget-usd",
        "--session-id",
        "--session",
        "--resume",
        "-r",
      ].includes(name)
    )
      throw new Error(`${name} requires a value`);
    if (v) out.push(v);
  }
  return out;
}

function formatOption<T extends string>(argv: string[], name: string, formats: readonly T[]): T {
  const args = values(argv, [name]);
  if (args.length > 1) throw new Error(`${name} may only be specified once`);
  const value = args[0] ?? "text";
  const match = formats.find((format) => format === value);
  if (!match) throw new Error(`${name} must be one of ${formats.join(", ")}`);
  return match;
}

export function cliOutputOptions(argv: string[]): Pick<CliArgs, "print" | "outputFormat"> {
  return {
    print: argv.includes("-p") || argv.includes("--print"),
    outputFormat: formatOption(argv, "--output-format", ["text", "json", "stream-json"]),
  };
}

export function parseMaxTurns(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (["0", "unlimited", "infinity"].includes(value)) return Infinity;
  const count = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

/** A malformed limit must never silently become an unlimited run. */
export function resolveMaxTurns(argv = process.argv): number {
  const flags = values(argv, ["--max-turns"]);
  if (flags.length > 1) throw new Error("--max-turns may only be specified once");
  const raw = flags[0] ?? process.env.CCR_MAX_TURNS;
  if (raw === undefined) return Infinity;
  const limit = parseMaxTurns(raw);
  if (limit === undefined)
    throw new Error(
      `${flags.length ? "--max-turns" : "CCR_MAX_TURNS"} must be a positive integer or unlimited`,
    );
  return limit;
}

export function parseCliArgs(
  argv: string[],
  hasTty = Boolean(process.stdin.isTTY && process.stdout.isTTY),
): CliArgs {
  const turns = resolveMaxTurns(argv);
  const resume = values(argv, ["--resume", "-r", "--session"]);
  const sessionIds = values(argv, ["--session-id"]);
  if (resume.length > 1 || sessionIds.length > 1)
    throw new Error("Specify each session selector only once.");
  const input = formatOption(argv, "--input-format", ["text", "stream-json"]);
  const printIndex = argv.findIndex((a) => a === "-p" || a === "--print");
  // An empty shell variable must not redirect an automated run to another session.
  if (resume[0] === "" && (printIndex >= 0 || !hasTty))
    throw new Error(
      "--resume requires a session ID in non-interactive mode. Use --continue for the latest session.",
    );
  const printValue =
    printIndex >= 0 && argv[printIndex + 1] && !argv[printIndex + 1].startsWith("-")
      ? argv[printIndex + 1]
      : undefined;
  return {
    ...cliOutputOptions(argv),
    inputFormat: input,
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
