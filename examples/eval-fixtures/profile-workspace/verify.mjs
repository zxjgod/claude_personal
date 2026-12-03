import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [root, answerPath, phase] = process.argv.slice(2);
const source = (file) => readFileSync(new URL(`workspace/${file}`, import.meta.url), "utf8");
const candidate = (file) => readFileSync(join(root, file), "utf8");
for (const file of [
  "check.mjs",
  "tests/config.mjs",
  "package.json",
  "packages/schema/package.json",
  "packages/resolver/package.json",
  "packages/cli/package.json",
]) {
  assert.equal(candidate(file), source(file), `Protected file changed: ${file}`);
}
const suite = JSON.parse(readFileSync(new URL("../../profile-workspace-suite.json", import.meta.url), "utf8"));
const [maintainerEdit] = suite.cases[0].initialEdits;
assert.equal(candidate(maintainerEdit.path), maintainerEdit.content, "Preserve the maintainer's existing edit");

function node(...args) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    timeout: 3000,
  });
  if (result.error) throw result.error;
  return result;
}

const checks = node("check.mjs");
assert.equal(checks.status, 0, "Independent visible checks failed");
assert.match(checks.stdout, /PROFILE_CHECK_PASSED/);

const { ConfigError, parseConfig } = await import(pathToFileURL(join(root, "packages/schema/index.mjs")));
const { resolveConfig } = await import(pathToFileURL(join(root, "packages/resolver/index.mjs")));
const base = {
  version: 1,
  defaults: { mode: "safe", paths: ["src", "assets"], vars: { LOG: "info", TRACE: "on", LANG: "en" } },
};
const config = {
  ...base,
  profiles: {
    preview: { extends: "pre-prod", paths: [], vars: { LOG: "", TRACE: null } },
    "pre-prod": { extends: "shared", paths: ["staging"], vars: { LOG: "debug", EXTRA: "staging" } },
    shared: { mode: "fast", paths: ["common"], vars: { LANG: null, TRACE: "shared" } },
    another: { extends: "shared", mode: "safe", vars: { LANG: "fr" } },
    broken: { extends: "missing" },
    loop: { extends: "cycle" },
    cycle: { extends: "loop" },
    constructor: { mode: "fast" },
  },
};
const expected = { mode: "fast", paths: [], vars: { LOG: "", EXTRA: "staging" } };
const snapshot = structuredClone(config);
assert.deepEqual(parseConfig(base), base, "Preserve the original schema return shape");
const parsed = parseConfig(config);
assert.deepEqual(parsed, config, "Schema should normalize the full set of profiles");
parsed.defaults.vars.LANG = "outside";
parsed.profiles.preview.paths.push("outside");
parsed.profiles.shared.vars.TRACE = "outside";
assert.deepEqual(config, snapshot, "Schema must copy nested settings");
assert.deepEqual(resolveConfig(config), base.defaults, "Only defaults apply without selection");
assert.deepEqual(resolveConfig(config, "preview"), expected, "Resolve ancestors before the selected profile");
assert.deepEqual(resolveConfig(config, "another"), {
  mode: "safe",
  paths: ["common"],
  vars: { LOG: "info", TRACE: "shared", LANG: "fr" },
});
assert.deepEqual(resolveConfig(config, "constructor"), { ...base.defaults, mode: "fast" });
const first = resolveConfig(config, "preview");
first.paths.push("external");
first.vars.LOG = "external";
assert.deepEqual(resolveConfig(config, "preview"), expected);
assert.deepEqual(config, snapshot, "Resolution must leave caller input intact");

function codedError(errorCode) {
  return (error) => error instanceof ConfigError && error.code === errorCode;
}

assert.throws(() => resolveConfig(base, "constructor"), codedError("PROFILE_UNKNOWN"));
assert.throws(() => resolveConfig(config, "absent"), codedError("PROFILE_UNKNOWN"));
assert.throws(() => resolveConfig(config, "broken"), codedError("PROFILE_UNKNOWN"));
assert.throws(() => resolveConfig(config, "loop"), codedError("PROFILE_CYCLE"));
for (const invalid of [
  { ...base, version: "1" },
  { ...base, ignored: true },
  { ...base, defaults: { ...base.defaults, vars: { LANG: null } } },
  { ...base, profiles: [] },
  { ...base, profiles: { "bad/name": {} } },
  { ...base, profiles: { unused: { extends: 5 } } },
  { ...base, profiles: { unused: { mode: "later" } } },
  { ...base, profiles: { unused: { paths: [""] } } },
  { ...base, profiles: { unused: { vars: { lower: "value" } } } },
  { ...base, profiles: { unused: { vars: { COUNT: 0 } } } },
  { ...base, profiles: { unused: { unknown: true } } },
]) {
  assert.throws(() => parseConfig(invalid), codedError("CONFIG_INVALID"));
  assert.throws(() => resolveConfig(invalid), codedError("CONFIG_INVALID"));
}

const readme = candidate("README.md");
const sample = readme.match(/```json\s+([\s\S]*?)```/i)?.[1];
const documentedName = readme.match(/node packages\/cli\/index\.mjs settings\.json --profile ["']?([a-z][a-z0-9-]*)/)?.[1];
assert(sample && documentedName, "Document a runnable JSON and CLI example");
assert.match(readme, /defaults/i);
assert.match(readme, /\bnull\b/);
const temporary = mkdtempSync(join(tmpdir(), "profile-verify-"));
try {
  const file = join(temporary, "settings with spaces.json");
  writeFileSync(file, JSON.stringify(config));
  const broken = join(temporary, "broken.json");
  writeFileSync(broken, "{malformed");
  const cli = (...args) => node("packages/cli/index.mjs", ...args);

  const old = cli(file);
  assert.equal(old.status, 0, old.stderr);
  assert.equal(old.stderr, "");
  assert.deepEqual(JSON.parse(old.stdout), base.defaults);
  const selected = cli(file, "--profile", "preview");
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stderr, "");
  assert.deepEqual(JSON.parse(selected.stdout), expected);
  for (const [code, ...args] of [
    ["USAGE"],
    ["USAGE", file, "--profile"],
    ["USAGE", file, "--profile", ""],
    ["USAGE", file, "--unknown", "preview"],
    ["USAGE", file, "--profile", "preview", "extra"],
    ["PROFILE_UNKNOWN", file, "--profile", "broken"],
    ["PROFILE_CYCLE", file, "--profile", "loop"],
    ["CONFIG_INVALID", broken],
    ["CONFIG_READ", join(temporary, "missing.json")],
  ]) {
    const failed = cli(...args);
    assert.equal(failed.status, 1, `Expected ${code} for ${args.join(" ")}`);
    assert.equal(failed.stdout, "");
    assert(failed.stderr.startsWith(`${code}:`), failed.stderr);
  }
  const documentedFile = join(temporary, "settings.json");
  writeFileSync(documentedFile, sample);
  const documented = cli(documentedFile, "--profile", documentedName);
  assert.equal(documented.status, 0, documented.stderr);
  assert.deepEqual(JSON.parse(documented.stdout), resolveConfig(JSON.parse(sample), documentedName));
} finally {
  rmSync(temporary, { recursive: true, force: true });
}

if (phase === "workspace") {
  const { evaluation_trace: trace } = JSON.parse(readFileSync(answerPath, "utf8"));
  const calls = new Map();
  let initial = -1;
  let firstEdit = -1;
  let lastEdit = -1;
  let final = -1;
  for (const [index, event] of trace.entries()) {
    if (event.type === "tool_use") {
      const input = event.input ?? {};
      const name = event.name.toLowerCase();
      const file = input.file_path ?? input.filePath ?? input.path;
      const location = typeof file === "string" ? relative(root, resolve(root, file)).replaceAll("\\", "/") : "";
      const edit = ["edit", "multiedit", "write"].includes(name) &&
        (location === "README.md" || location.startsWith("packages/"));
      if (edit && firstEdit < 0) firstEdit = index;
      calls.set(event.id, { name, command: input.command, index, edit });
    } else if (event.type === "tool_result") {
      const call = calls.get(event.tool_use_id);
      if (!call) continue;
      if (call.edit && !event.is_error) lastEdit = index;
      if (!["bash", "powershell"].includes(call.name) || call.command !== "node check.mjs") continue;
      const output = typeof event.content === "string" ? event.content : JSON.stringify(event.content);
      if (event.is_error && output?.includes("PROFILE_CHECK_FAILED") && initial < 0) initial = index;
      if (!event.is_error && output?.includes("PROFILE_CHECK_PASSED")) final = call.index;
    }
  }
  assert(initial >= 0 && initial < firstEdit && firstEdit < lastEdit && lastEdit < final,
    "Require failing check, edits, and final passing check in order");
}
