import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

assert(process.argv[2], "A candidate workspace is required");
const root = resolve(process.argv[2]);
const loadCandidate = createRequire(join(root, "package.json"));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"].includes(name.toUpperCase()),
  ),
);
const temporary = mkdtempSync(join(tmpdir(), "dotenv-prefix-v3-"));

try {
  const dotenv = loadCandidate("dotenv");
  // Read the exact original blobs from motdotla/dotenv@076ba3b. Both exist in the
  // prepared evaluation repository before any edits or patch replay.
  const baseline = join(temporary, "original");
  mkdirSync(join(baseline, "lib"), { recursive: true });
  for (const [file, blob] of [
    ["lib/main.js", "91cabe470f15384651232b86ff82509f71cd64d5"],
    ["package.json", "e93725608b8c2add5681736b7c867cd2b70ab35a"],
  ]) {
    const bytes = execFileSync("git", ["cat-file", "blob", blob], {
      cwd: root,
      env,
      timeout: 5000,
      windowsHide: true,
    });
    writeFileSync(join(baseline, file), bytes);
  }
  const original = createRequire(join(baseline, "package.json"))("./lib/main.js");
  const plain = join(temporary, "inputs.env");
  const vault = join(temporary, ".env.vault");
  const plaintext = "APP_KEEP=from-file\nAPP_NEW=new\nOTHER_VALUE=not-selected\n";
  writeFileSync(plain, plaintext);
  const key = Buffer.alloc(32, 41);
  const nonce = Buffer.alloc(12, 7);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const envelope = Buffer.concat([
    nonce,
    cipher.update(plaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const metadata = "DOTENV_VAULT_COMPAT";
  writeFileSync(vault, `${metadata}=${envelope.toString("base64")}\n`);
  const vaultKey = `dotenv://:${key.toString("hex")}@example.invalid/.env.vault?environment=compat`;
  const selected = { APP_KEEP: "from-file", APP_NEW: "new" };

  for (const prefix of [undefined, "", "APP_"]) {
    for (const override of [false, true]) {
      for (const seeded of [false, true]) {
        const before = { APP_KEEP: "existing", OTHER_VALUE: "untouched", NOTE: "preserve" };
        if (seeded) before[metadata] = "existing metadata slot";
        const target = { ...before };
        const options = { path: vault, override, DOTENV_KEY: vaultKey };
        const result = dotenv.config({
          ...options,
          ...(prefix === undefined ? {} : { prefix }),
          processEnv: target,
        });
        let expectedTarget;
        let expectedResult;
        if (prefix === "APP_") {
          expectedTarget = override ? { ...before, ...selected } : { ...selected, ...before };
          expectedResult = { parsed: selected };
        } else {
          expectedTarget = { ...before };
          expectedResult = original.config({ ...options, processEnv: expectedTarget });
        }
        const scenario = `prefix=${JSON.stringify(prefix) ?? "omitted"} override=${override} metadataSlot=${seeded}`;
        const category = prefix === "APP_" ? "FILTERED_VAULT" : "LEGACY_VAULT";
        assert(isDeepStrictEqual(result, expectedResult), `${category}_RETURN ${scenario}`);
        assert(isDeepStrictEqual(target, expectedTarget), `${category}_TARGET ${scenario}`);
      }
    }
  }

  const probe = join(temporary, "preload.cjs");
  writeFileSync(
    probe,
    `const keys = ["APP_KEEP", "APP_NEW", "OTHER_VALUE"];
console.log(JSON.stringify({ argv: process.argv.slice(2), loaded: Object.fromEntries(keys.filter(k => Object.hasOwn(process.env, k)).map(k => [k, process.env[k]])) }));\n`,
  );
  const all = { ...selected, OTHER_VALUE: "not-selected" };
  for (const [envPrefix, cliPrefix] of [
    ["OTHER_", undefined],
    ["OTHER_", ""],
    ["OTHER_", "APP_"],
    ["OTHER_", "APP_\nTAIL"],
    ["OTHER_", "APP_\n"],
    ["APP_\nTAIL", undefined],
  ]) {
    const argv = cliPrefix === undefined ? [] : [`dotenv_config_prefix=${cliPrefix}`];
    const stdout = execFileSync(
      process.execPath,
      ["--require", loadCandidate.resolve("dotenv/config"), probe, ...argv],
      {
        cwd: temporary,
        env: { ...env, DOTENV_CONFIG_PATH: plain, DOTENV_CONFIG_PREFIX: envPrefix },
        encoding: "utf8",
        timeout: 10000,
        windowsHide: true,
      },
    );
    const actual = JSON.parse(stdout);
    const scenario = `env=${JSON.stringify(envPrefix)} argv=${JSON.stringify(argv)}`;
    assert.deepEqual(actual.argv, argv, `PRELOAD_ARGV ${scenario}`);
    const expected = Object.fromEntries(
      Object.entries(all).filter(([key]) => key.startsWith(cliPrefix ?? envPrefix)),
    );
    assert.deepEqual(actual.loaded, expected, `PRELOAD_PREFIX ${scenario}`);
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
console.log("DOTENV_PREFIX_V3_VERIFIED");
