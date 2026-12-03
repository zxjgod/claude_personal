import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../packages/resolver/index.mjs";

const base = { version: 1, defaults: { mode: "safe", paths: ["src"], vars: { LOG: "info" } } };

test("version 1 configuration without profiles still resolves", () => {
  assert.deepEqual(resolveConfig(base), base.defaults);
});

test("a selected profile overrides defaults through the public API", () => {
  const config = { ...base, profiles: { local: { mode: "fast", vars: { LOG: "debug" } } } };
  assert.deepEqual(resolveConfig(config, "local"), {
    mode: "fast",
    paths: ["src"],
    vars: { LOG: "debug" },
  });
});

test("the CLI accepts a profile following the file path", () => {
  const temporary = mkdtempSync(join(tmpdir(), "profile-check-"));
  try {
    const file = join(temporary, "config.json");
    writeFileSync(file, JSON.stringify({ ...base, profiles: { local: { paths: ["lib"] } } }));
    const result = spawnSync(process.execPath, ["packages/cli/index.mjs", file, "--profile", "local"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { ...base.defaults, paths: ["lib"] });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
