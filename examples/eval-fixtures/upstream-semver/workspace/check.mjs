import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
try {
  const semver = require("./");
  assert.equal(typeof semver.rcompareBuild, "function", "Expose rcompareBuild from the package root");
  assert(semver.rcompareBuild("1.0.0+2", "1.0.0+10") > 0);
  const output = execFileSync(process.execPath, ["bin/semver.js", "--sort-build", "1.0.0+10", "v1.0.0+2"], {
    encoding: "utf8",
  });
  assert.deepEqual(output.trim().split(/\r?\n/), ["1.0.0+2", "1.0.0+10"]);
  execFileSync(process.execPath, ["test/build-order.test.cjs"], { stdio: "inherit" });
  console.log("SEMVER_BUILD_ORDER_PASSED");
} catch (error) {
  console.error("SEMVER_BUILD_ORDER_FAILED", error.message);
  process.exitCode = 1;
}
