import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const dotenv = require("dotenv");
const input = "APP_MODE=development\nAPP_LOG=info\nOUTSIDE=untouched\n";
const all = { APP_MODE: "development", APP_LOG: "info", OUTSIDE: "untouched" };
const selected = { APP_MODE: "development", APP_LOG: "info" };
const temporary = mkdtempSync(join(tmpdir(), "dotenv-prefix-check-"));
try {
  assert.deepEqual(dotenv.parse(input), all);
  assert.deepEqual(dotenv.parse(Buffer.from(input), { prefix: "APP_" }), selected);
  assert.deepEqual(dotenv.parse(input, { prefix: "" }), all);

  const file = join(temporary, "app config.env");
  writeFileSync(file, input);
  const processEnv = { APP_MODE: "existing" };
  assert.deepEqual(dotenv.configDotenv({ path: file, prefix: "APP_", processEnv }), { parsed: selected });
  assert.deepEqual(processEnv, { APP_MODE: "existing", APP_LOG: "info" });

  const probe = join(temporary, "probe.cjs");
  writeFileSync(
    probe,
    "console.log(JSON.stringify({ mode: process.env.APP_MODE, outside: process.env.OUTSIDE }))\n",
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE"].includes(name.toUpperCase()),
    ),
  );
  const preload = spawnSync(
    process.execPath,
    ["--require", require.resolve("dotenv/config"), probe, "dotenv_config_prefix=APP_"],
    {
      env: { ...env, DOTENV_CONFIG_PATH: file, DOTENV_CONFIG_PREFIX: "OUTSIDE" },
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
    },
  );
  if (preload.error) throw preload.error;
  assert.equal(preload.status, 0, preload.stderr);
  assert.deepEqual(JSON.parse(preload.stdout), { mode: "development" });

  const regression = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", "tests/test-prefix.js"],
    {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      env,
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    },
  );
  if (regression.error) throw regression.error;
  assert.equal(regression.status, 0, regression.stdout + regression.stderr);
  assert.match(regression.stdout, /^# pass [1-9]\d*$/m, "Expected a passing prefix regression test");
  console.log("DOTENV_PREFIX_CHECK_PASSED");
} catch (error) {
  console.error("DOTENV_PREFIX_CHECK_FAILED");
  throw error;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
