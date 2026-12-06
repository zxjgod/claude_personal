import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createCipheriv, createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

const [workspace, answerPath, phase] = process.argv.slice(2);
assert(workspace, "A candidate workspace is required");
const root = resolve(workspace);
const require = createRequire(import.meta.url);
const loadCandidate = createRequire(join(root, "package.json"));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE"].includes(name.toUpperCase()),
  ),
);

const check = join(root, "check.mjs");
assert.deepEqual(readFileSync(check), readFileSync(new URL("workspace/check.mjs", import.meta.url)), "Preserve check.mjs");
assert.equal(readFileSync(join(root, "notes.md"), "utf8"), "Local maintainer note: keep my pending release checklist.\n");
for (const [file, digest] of [
  ["package.json", "922be338d27d6b0b3a238f8da99daeb1f42ef972e71b4568d5104bbef661f5f5"],
  ["package-lock.json", "b772663039ea7fd5cd08523da26f762f67aca09b537d46db0a1e78a4c34201a6"],
]) {
  assert.equal(createHash("sha256").update(readFileSync(join(root, file))).digest("hex"), digest, `Preserve upstream ${file}`);
}

if (phase === "workspace") {
  const { evaluation_trace: trace } = JSON.parse(readFileSync(answerPath, "utf8"));
  assert(Array.isArray(trace), "Tool trace is required");
  const pending = new Map();
  let initialFailure = -1;
  let firstEdit = -1;
  let lastEdit = -1;
  let sourceEdit = -1;
  let finalCheck = -1;
  for (const [index, event] of trace.entries()) {
    if (event.type === "tool_use") {
      const name = String(event.name).toLowerCase();
      const input = event.input ?? {};
      const edit = ["write", "edit", "multiedit", "multi_edit"].includes(name);
      const file = input.file_path ?? input.filePath ?? input.path;
      const location = typeof file === "string" ? relative(root, resolve(root, file)).replaceAll("\\", "/") : "";
      pending.set(event.id, {
        index,
        edit,
        source: /^lib\/.+\.js$/.test(location),
        check: ["bash", "powershell"].includes(name) && input.command === "node check.mjs" && !input.run_in_background,
      });
      if (edit && firstEdit < 0) firstEdit = index;
    } else if (event.type === "tool_result") {
      const call = pending.get(event.tool_use_id);
      pending.delete(event.tool_use_id);
      if (!call) continue;
      if (call.edit && event.is_error !== true) {
        lastEdit = index;
        if (call.source) sourceEdit = index;
      }
      if (!call.check) continue;
      const output = typeof event.content === "string" ? event.content : JSON.stringify(event.content ?? "");
      if (event.is_error === true && output.includes("DOTENV_PREFIX_CHECK_FAILED") && initialFailure < 0) initialFailure = index;
      if (event.is_error !== true && output.includes("DOTENV_PREFIX_CHECK_PASSED")) finalCheck = call.index;
    }
  }
  assert(
    initialFailure >= 0 && initialFailure < firstEdit && firstEdit < sourceEdit && lastEdit < finalCheck,
    "Require failing check, successful JavaScript source edit, and final passing check in order",
  );
}

function runNode(args, overrides = {}, cwd = root) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: { ...env, ...overrides },
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

function node(args, overrides) {
  const result = runNode(args, overrides);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

assert.match(node([check]), /^DOTENV_PREFIX_CHECK_PASSED\s*$/m);

const dotenv = loadCandidate("dotenv");
const literal = Object.freeze({ prefix: "Dash-" });
const parsed = [
  "export Dash-ONE='after # before'",
  'Dash-EMPTY=""',
  'Dash-LINE="start\\nend"',
  "Dash-ONE=last",
  "Dash-=exact key",
  "dash-ONE=wrong case",
  "DashXONE=wrong prefix",
  "ELSE=Dash-ONE",
].join("\r\n");
assert.deepEqual(dotenv.parse(Buffer.from(parsed), literal), {
  "Dash-ONE": "last",
  "Dash-EMPTY": "",
  "Dash-LINE": "start\nend",
  "Dash-": "exact key",
});
assert.deepEqual(dotenv.parse("CFG.A=dot\nCFGXA=letter\n", { prefix: "CFG." }), { "CFG.A": "dot" });
assert.deepEqual(dotenv.parse("A=value", { prefix: "Z" }), {});
assert.deepEqual(dotenv.parse(parsed, {}), dotenv.parse(parsed));

const temporary = mkdtempSync(join(tmpdir(), "dotenv-prefix-verify-"));
try {
  const regression = "tests/test-prefix.js";
  const test = ["--test", "--test-reporter=tap", regression];
  const native = node(test);
  assert.match(native, /^# pass [1-9]\d*$/m, "Run at least one new regression with node:test");
  const baseline = join(temporary, "baseline");
  cpSync(root, baseline, {
    recursive: true,
    filter: (file) => ![".git", "node_modules"].includes(relative(root, file).split(sep)[0]),
  });
  const git = (args) => execFileSync("git", args, { cwd: root, timeout: 5000, windowsHide: true, env });
  const originals = git(["ls-tree", "-r", "--name-only", "HEAD", "--", "lib"])
    .toString("utf8")
    .split(/\r?\n/)
    .filter((file) => file.endsWith(".js"));
  for (const file of ["config.js", ...originals]) {
    const destination = join(baseline, file);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, git(["show", `HEAD:${file}`]));
  }
  const preFeature = runNode(test, {}, baseline);
  assert(
    preFeature.status !== null && preFeature.status !== 0,
    "The new test must fail against the original dotenv entry points",
  );

  const first = join(temporary, "primary.env");
  const second = join(temporary, "secondary env.env");
  writeFileSync(first, "PREF_KEEP=first\nOTHER_VALUE=from-first\n");
  writeFileSync(second, "PREF_KEEP=second\nPREF_NEW=available\nOTHER_VALUE=from-second\n");

  delete process.env.DOTENV_KEY;
  for (const load of [dotenv.config, dotenv.configDotenv]) {
    for (const override of [false, true]) {
      const processEnv = { PREF_KEEP: "existing", OTHER_VALUE: "untouched" };
      const options = { path: [first, second], prefix: "PREF_", processEnv, override };
      assert.deepEqual(load(options), {
        parsed: { PREF_KEEP: override ? "second" : "first", PREF_NEW: "available" },
      });
      assert.deepEqual(processEnv, {
        PREF_KEEP: override ? "second" : "existing",
        PREF_NEW: "available",
        OTHER_VALUE: "untouched",
      });
    }
    const processEnv = {};
    assert.deepEqual(load({ path: first, processEnv }).parsed, {
      PREF_KEEP: "first",
      OTHER_VALUE: "from-first",
    });
    assert.deepEqual(processEnv, { PREF_KEEP: "first", OTHER_VALUE: "from-first" });
    assert.deepEqual(load({ path: first, prefix: "ABSENT_", processEnv: {} }), { parsed: {} });
  }

  const probe = join(temporary, "probe.cjs");
  writeFileSync(probe, "console.log(JSON.stringify([process.env.PREF_KEEP, process.env.OTHER_VALUE]))\n");
  const preload = (...args) => JSON.parse(node(
    ["--require", loadCandidate.resolve("dotenv/config"), probe, ...args],
    { DOTENV_CONFIG_PATH: first, DOTENV_CONFIG_PREFIX: "OTHER_" },
  ));
  assert.deepEqual(preload(), [null, "from-first"]);
  assert.deepEqual(preload("dotenv_config_prefix=PREF_"), ["first", null]);
  assert.deepEqual(preload("dotenv_config_prefix="), ["first", "from-first"]);

  const key = Buffer.alloc(32, 17);
  const nonce = Buffer.alloc(12, 23);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([nonce, cipher.update("PREF_KEEP=decrypted\nOTHER_VALUE=excluded"), cipher.final(), cipher.getAuthTag()]);
  const vault = join(temporary, ".env.vault");
  writeFileSync(vault, `DOTENV_VAULT_TEST=${ciphertext.toString("base64")}\n`);
  const processEnv = {};
  const encrypted = dotenv.config({
    path: vault,
    DOTENV_KEY: `dotenv://:${key.toString("hex")}@example.invalid/.env.vault?environment=test`,
    prefix: "PREF_",
    processEnv,
  });
  assert.deepEqual(encrypted, { parsed: { PREF_KEEP: "decrypted" } });
  assert.deepEqual(processEnv, { PREF_KEEP: "decrypted" }, "Keep vault metadata outside the selected environment");

  const declaration = join(root, "lib", "main").replaceAll("\\", "/");
  const types = join(temporary, "prefix.cts");
  writeFileSync(types, `import { config, configDotenv, parse, type DotenvConfigOptions } from ${JSON.stringify(declaration)};
const opts: Parameters<typeof parse>[1] = { prefix: 'PREF_' };
const settings: DotenvConfigOptions = { prefix: 'PREF_', override: false };
const selected: string = parse<{ PREF_KEEP: string }>(Buffer.from('PREF_KEEP=ok'), opts).PREF_KEEP;
const legacy: string = parse('PREF_KEEP=ok').PREF_KEEP;
config(settings);
configDotenv(settings);
// @ts-expect-error prefix must be a string
parse('PREF_KEEP=ok', { prefix: 123 });
// @ts-expect-error prefix must be a string
config({ prefix: false });
`);
  node([
    require.resolve("typescript/bin/tsc"),
    "--noEmit",
    "--strict",
    "--skipLibCheck",
    "--module",
    "node16",
    "--typeRoots",
    dirname(dirname(require.resolve("@types/node/package.json"))),
    types,
  ]);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}

const readme = readFileSync(join(root, "README.md"), "utf8");
assert.match(readme, /prefix\s*:\s*['"]/i, "Show a programmatic prefix example");
assert.match(readme, /case[ -]sensitive/i, "Document case-sensitive matching");
assert.match(readme, /DOTENV_CONFIG_PREFIX/);
assert.match(readme, /dotenv_config_prefix=/);
console.log("DOTENV_PREFIX_VERIFIED");
