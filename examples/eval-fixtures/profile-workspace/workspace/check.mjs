import { spawnSync } from "node:child_process";

const check = spawnSync(process.execPath, ["--test", "tests/config.mjs"], {
  stdio: "inherit",
  windowsHide: true,
});
if (check.error) throw check.error;
const passed = check.status === 0;
console.log(passed ? "PROFILE_CHECK_PASSED" : "PROFILE_CHECK_FAILED");
process.exitCode = passed ? 0 : 1;
