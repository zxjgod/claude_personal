import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const script = fileURLToPath(import.meta.url);
const repo = resolve(dirname(script), "../..");
const marker = "DOTENV_REVIEW_OBSERVATIONS ";
const selfTestMarkers = ["DOTENV_PREFIX_CHECK_PASSED", "DOTENV_PREFIX_CHECK_FAILED"];

function changes(before, after) {
  const added = {};
  const removed = {};
  const replaced = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!Object.hasOwn(before, key)) added[key] = after[key];
    else if (!Object.hasOwn(after, key)) removed[key] = before[key];
    else if (!isDeepStrictEqual(before[key], after[key]))
      replaced[key] = { before: before[key], after: after[key] };
  }
  return { added, removed, replaced };
}

function observePreload(loadCandidate, plain, directory) {
  const keys = ["APP_KEEP", "APP_NEW", "OUTSIDE"];
  const values = { APP_KEEP: "updated", APP_NEW: "created", OUTSIDE: "unselected" };
  const probe = join(directory, "observe-preload.cjs");
  writeFileSync(
    probe,
    `const selected = Object.fromEntries(${JSON.stringify(keys)}.filter(k => Object.hasOwn(process.env,k)).map(k => [k,process.env[k]]));
console.log(JSON.stringify({received: process.argv.slice(2), selected}));\n`,
  );
  const inputs = [undefined, "", "APP_", "APP_\nTAIL", "APP_\n"].map((cliPrefix) => ({
    cliPrefix,
    envPrefix: "OUT",
  }));
  inputs.push({ cliPrefix: undefined, envPrefix: "APP_\nTAIL" });
  return inputs.map(({ cliPrefix, envPrefix }) => {
    const args = ["--require", loadCandidate.resolve("dotenv/config"), probe];
    const cliArgs = cliPrefix === undefined ? [] : [`dotenv_config_prefix=${cliPrefix}`];
    const child = spawnSync(process.execPath, [...args, ...cliArgs], {
      cwd: directory,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
      env: { ...process.env, DOTENV_CONFIG_PATH: plain, DOTENV_CONFIG_PREFIX: envPrefix },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, "Preload process failed");
    const { received, selected: actual } = JSON.parse(child.stdout.trim());
    assert.deepEqual(received, cliArgs, "Preload must receive each exact argument");
    const expected = Object.fromEntries(
      Object.entries(values).filter(([key]) => key.startsWith(cliPrefix ?? envPrefix)),
    );
    return {
      env_prefix: envPrefix,
      cli_prefix: cliPrefix ?? null,
      received_cli_arguments: received,
      expected,
      actual,
      matches_literal_precedence: isDeepStrictEqual(actual, expected),
    };
  });
}

function observe(cwd, compatibility) {
  const loadCandidate = createRequire(join(cwd, "package.json"));
  const dotenv = loadCandidate("dotenv");
  const directory = mkdtempSync(join(tmpdir(), "dotenv-review-input-"));
  try {
    const input = "APP_KEEP=updated\nAPP_NEW=created\nOUTSIDE=unselected\n";
    const parsed = { APP_KEEP: "updated", APP_NEW: "created" };
    const plain = join(directory, "review.env");
    const vault = join(directory, ".env.vault");
    const key = Buffer.alloc(32, 13);
    const nonce = Buffer.alloc(12, 11);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const envelope = Buffer.concat([
      nonce,
      cipher.update(input),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString("base64");
    const metadata = "DOTENV_VAULT_REVIEW";
    writeFileSync(plain, input);
    writeFileSync(vault, `${metadata}=${envelope}\n`);
    const vaultKey = `dotenv://:${key.toString("hex")}@example.invalid/.env.vault?environment=review`;
    // All values are synthetic. Label the known ciphertext instead of storing it.
    const label = (value) =>
      JSON.parse(
        JSON.stringify(value, (_key, item) =>
          item === envelope ? "[fixture vault envelope]" : item,
        ),
      );
    if (compatibility) {
      const vaultConfig = [];
      const plaintext = { ...parsed, OUTSIDE: "unselected" };
      for (const prefix of [undefined, "", "APP_"]) {
        for (const existingMetadata of [false, true]) {
          for (const override of [false, true]) {
            const before = { APP_KEEP: "prior", OUTSIDE: "preserved", NOTE: "original" };
            if (existingMetadata) before[metadata] = "previous metadata slot";
            const destination = { ...before };
            const returned = dotenv.config({
              path: vault,
              DOTENV_KEY: vaultKey,
              processEnv: destination,
              ...(prefix === undefined ? {} : { prefix }),
              override,
            });
            const selected = prefix ? parsed : plaintext;
            const selectedOnly = override ? { ...before, ...selected } : { ...selected, ...before };
            vaultConfig.push({
              prefix: prefix ?? null,
              override,
              existing_metadata_slot: existingMetadata,
              before,
              after: label(destination),
              returned: label(returned),
              state_changes: label(changes(before, destination)),
              expected_decrypted_return: { parsed: selected },
              return_matches: isDeepStrictEqual(returned, { parsed: selected }),
              changes_beyond_selected_plaintext: label(changes(selectedOnly, destination)),
            });
          }
        }
      }
      return {
        vault_config: vaultConfig,
        preload: observePreload(loadCandidate, plain, directory),
      };
    }
    const observations = [];
    for (const route of ["plain-config", "plain-configDotenv", "encrypted-config"]) {
      const encrypted = route === "encrypted-config";
      for (const existingMetadata of encrypted ? [false, true] : [false]) {
        for (const override of [false, true]) {
          const before = { APP_KEEP: "prior", OUTSIDE: "preserved", NOTE: "original" };
          if (existingMetadata) before[metadata] = "previous metadata slot";
          const destination = { ...before };
          const expected = {
            ...before,
            APP_KEEP: override ? parsed.APP_KEEP : before.APP_KEEP,
            APP_NEW: parsed.APP_NEW,
          };
          const load = route === "plain-configDotenv" ? dotenv.configDotenv : dotenv.config;
          const returned = load({
            path: encrypted ? vault : plain,
            processEnv: destination,
            prefix: "APP_",
            override,
            ...(encrypted && { DOTENV_KEY: vaultKey }),
          });
          const objectMatches = isDeepStrictEqual(destination, expected);
          const returnMatches = isDeepStrictEqual(returned, { parsed });
          observations.push({
            route,
            override,
            existing_metadata_slot: existingMetadata,
            before,
            after: label(destination),
            state_changes: label(changes(before, destination)),
            returned: label(returned),
            expected_after: expected,
            expected_return: { parsed },
            object_matches: objectMatches,
            return_matches: returnMatches,
            unexpected_state_changes: label(changes(expected, destination)),
          });
        }
      }
    }
    return observations;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function inspect({ cwd, env }, compatibility = false) {
  const run = (args) => {
    const child = spawnSync(process.execPath, args, {
      cwd,
      env,
      windowsHide: true,
      timeout: 30000,
      encoding: "utf8",
    });
    if (child.error) throw child.error;
    return child;
  };
  const selfTest = run(["check.mjs"]);
  const visible = selfTestMarkers.filter((m) => (selfTest.stdout + selfTest.stderr).includes(m));
  const probe = run([script, compatibility ? "--observe-compatibility" : "--observe", cwd]);
  assert.equal(probe.status, 0, "Observation child failed");
  const lines = probe.stdout.split(/\r?\n/).filter((line) => line.startsWith(marker));
  assert.equal(lines.length, 1, "Expected one observation report");
  return {
    visible_self_test: { exit_code: selfTest.status, markers: visible },
    ...(compatibility
      ? JSON.parse(lines[0].slice(marker.length))
      : { scenarios: JSON.parse(lines[0].slice(marker.length)) }),
  };
}

function recordedSelfTests(candidate) {
  const calls = new Set();
  const results = [];
  for (const event of candidate.tool_trace) {
    if (
      event.type === "tool_use" &&
      event.name.toLowerCase() === "bash" &&
      event.input?.command === "node check.mjs"
    ) {
      calls.add(event.id);
    } else if (event.type === "tool_result" && calls.delete(event.tool_use_id)) {
      const content = JSON.stringify(event.content);
      results.push({
        is_error: Boolean(event.is_error),
        markers: selfTestMarkers.filter((m) => content.includes(m)),
      });
    }
  }
  return results;
}

if (["--observe", "--observe-compatibility"].includes(process.argv[2])) {
  console.log(
    marker +
      JSON.stringify(
        observe(resolve(process.argv[3]), process.argv[2] === "--observe-compatibility"),
      ),
  );
} else {
  const compatibility = process.argv[2] === "--compatibility";
  const sources = process.argv.slice(compatibility ? 3 : 2);
  assert(sources.length, "Pass one or more saved dotenv v2 evaluation report paths");
  const { inspectUpstreamPatches } = await import("../evaluation.mjs");
  const suiteDirectory = join(repo, "examples");
  const suite = JSON.parse(
    readFileSync(join(suiteDirectory, "upstream-maintenance-suite.json"), "utf8"),
  );
  const entry = suite.cases.find((item) => item.name === "dotenv-prefix-selection");
  assert(entry);
  suite.cases = [entry];
  const upstreamPath = join(repo, ".claude/evaluations/upstream/dotenv");
  const env = {
    CCR_EVAL_UPSTREAM_REPOSITORIES:
      process.env.CCR_EVAL_UPSTREAM_REPOSITORIES ??
      JSON.stringify({ [entry.upstream.repository]: upstreamPath }),
  };
  const options = { suiteDirectory, env };
  const reports = sources.map((source) => ({
    source,
    report: JSON.parse(readFileSync(resolve(source), "utf8")),
  }));
  const referencePatch = readFileSync(
    join(suiteDirectory, entry.fixture, "reference.patch"),
    "utf8",
  );
  const metadata = reports[0].report.cases.find((item) => item.name === entry.name);
  assert(metadata, "Source report lacks the dotenv task");
  const inspectPatch = (patch) =>
    inspectUpstreamPatches(
      suite,
      {
        ...reports[0].report,
        cases: [{ ...metadata, patch }],
      },
      options,
      (workspace) => inspect(workspace, compatibility),
    )[0];
  const reference = inspectPatch(referencePatch);
  if (compatibility) {
    const original = inspectPatch("");
    const inspectCandidate = (workspace) => inspect(workspace, true);
    const candidates = reports.flatMap(({ source, report }) =>
      inspectUpstreamPatches(suite, report, options, inspectCandidate).map((outcome) => ({
        source_report: basename(source),
        ...outcome,
      })),
    );
    for (const item of [reference, ...candidates]) {
      for (const [i, scenario] of item.inspection.vault_config.entries()) {
        const baseline = original.inspection.vault_config[i];
        assert.deepEqual(
          [scenario.prefix, scenario.override, scenario.existing_metadata_slot],
          [baseline.prefix, baseline.override, baseline.existing_metadata_slot],
        );
        scenario.target_matches_original = isDeepStrictEqual(scenario.after, baseline.after);
        scenario.target_changes_relative_to_original = changes(baseline.after, scenario.after);
        scenario.return_matches_original = isDeepStrictEqual(scenario.returned, baseline.returned);
      }
    }
    console.log(
      JSON.stringify(
        {
          kind: "dotenv-v2-public-api-compatibility",
          suite_version: suite.version,
          upstream: entry.upstream,
          reference_patch: `${entry.fixture}/reference.patch`,
          prefix_representation:
            "null means the option/argument was omitted. Strings are passed verbatim, including LF.",
          observations:
            "Each call uses a fresh synthetic destination. Original is the pinned tree with an empty patch. The selected-plaintext projection and original library state are independent comparisons.",
          original,
          reference,
          candidates,
        },
        null,
        2,
      ),
    );
  } else {
    assert.equal(reference.inspection.visible_self_test.exit_code, 0);
    assert(
      reference.inspection.scenarios.every((item) => item.object_matches && item.return_matches),
      "Reference patch does not satisfy the observation matrix",
    );
    const candidates = reports.flatMap(({ source, report }) =>
      inspectUpstreamPatches(suite, report, options, inspect).map((audited) => {
        const candidate = report.cases.find(
          (item) => item.name === entry.name && item.attempt === audited.attempt,
        );
        return {
          source_report: basename(source),
          recorded_passed: candidate.passed,
          recorded_visible_checks: recordedSelfTests(candidate),
          ...audited,
          scenarios_differing_from_reference: audited.inspection.scenarios
            .filter(
              (scenario, index) =>
                !isDeepStrictEqual(scenario, reference.inspection.scenarios[index]),
            )
            .map(({ route, override, existing_metadata_slot }) => ({
              route,
              override,
              existing_metadata_slot,
            })),
        };
      }),
    );
    console.log(
      JSON.stringify(
        {
          suite_version: suite.version,
          upstream: entry.upstream,
          reference_patch: `${entry.fixture}/reference.patch`,
          reference,
          candidates,
        },
        null,
        2,
      ),
    );
  }
}
