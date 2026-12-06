import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import dotenv from "dotenv";
import { resolveProviderConfig } from "../dist/llm-adapter.js";
import { query } from "../dist/sdk.js";
import {
  externalCommandEnvironment,
  replayEvaluationPatches,
  runEvaluation,
  writeEvaluation,
} from "./evaluation.mjs";

const suitePath = process.argv[2];
if (!suitePath)
  throw new Error(
    "Usage: npm run eval -- <suite.json> [--case=name] [--command=claude] [--model=name] [--repeat=2]",
  );
const flag = (name) =>
  process.argv
    .slice(3)
    .find((arg) => arg.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
const suite = JSON.parse(readFileSync(resolve(suitePath), "utf8"));
const caseName = flag("case");
if (caseName !== undefined) {
  const matches = suite.cases.filter((entry) => entry.name === caseName);
  if (matches.length !== 1)
    throw new Error(`Expected exactly one case named ${JSON.stringify(caseName)}`);
  suite.cases = matches;
}
const suiteDirectory = dirname(resolve(suitePath));
if (process.argv.slice(3).some((arg) => arg.startsWith("--replay"))) {
  const path = flag("replay-report");
  if (
    !path ||
    process.argv
      .slice(3)
      .some((arg) => !arg.startsWith("--case=") && arg !== `--replay-report=${path}`)
  )
    throw new Error(
      "Use --replay-report=<report.json> and an optional --case=<name> for an offline patch audit",
    );
  const report = JSON.parse(readFileSync(resolve(path), "utf8"));
  const outcomes = replayEvaluationPatches(suite, report, { suiteDirectory });
  console.log(JSON.stringify({ source_report: path, cases: outcomes }, null, 2));
  process.exitCode = outcomes.every((item) => item.patch_passed) ? 0 : 1;
} else {
  dotenv.config();
  const config = resolveProviderConfig({
    provider: process.env.LLM_PROVIDER ?? "openai",
    model: flag("model") ?? suite.model ?? process.env.LLM_MODEL,
    apiKey: process.env.LLM_API_KEY ?? "",
    baseURL: process.env.LLM_BASE_URL,
  });
  const report = await runEvaluation(suite, {
    suiteDirectory,
    repeat: Number(flag("repeat") ?? 1),
    cliExecutable: flag("command"),
    env: externalCommandEnvironment(flag("command"), config),
    model: config.model,
    provider: config.provider,
    query,
    onCase: (result) =>
      console.error(
        JSON.stringify({
          case: result.name,
          attempt: result.attempt,
          passed: result.passed,
          duration_ms: result.duration_ms,
        }),
      ),
  });
  const output = writeEvaluation(report, resolve(".claude/evaluations"));
  console.log(JSON.stringify({ output, passed: report.passed, total: report.total }));
  if (report.passed !== report.total) process.exitCode = 1;
}
