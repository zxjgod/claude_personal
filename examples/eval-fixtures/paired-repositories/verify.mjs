import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [workspace, answerPath, phase] = process.argv.slice(2);
assert(workspace && ["workspace", "patch-replay"].includes(phase), "Expected a candidate and verification phase");
const consumer = realpathSync.native(workspace);
const { cases } = JSON.parse(readFileSync(new URL("../../paired-repositories-suite.json", import.meta.url), "utf8"));
const { repositories } = cases.find(({ name }) => name === "weighted-inventory-adjustment");
const library = realpathSync.native(join(dirname(consumer), repositories[1].path));
const { evaluation_trace: trace, evaluation_repository_heads: initialHeads } =
  phase === "workspace" ? JSON.parse(readFileSync(answerPath, "utf8")) : {};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 3000, windowsHide: true });
}

for (const [index, root] of [consumer, library].entries()) {
  const { files, initialEdits } = repositories[index];
  const name = repositories[index].path;
  const candidate = (file) => readFileSync(join(root, file), "utf8");
  assert.equal(realpathSync.native(git(root, "rev-parse", "--show-toplevel").trim()), root, `${name} needs its own Git root`);
  if (phase === "workspace") {
    assert(
      initialHeads && Object.hasOwn(initialHeads, name) && typeof initialHeads[name] === "string",
      `Missing the initial HEAD for ${name}`,
    );
    assert.equal(
      git(root, "rev-parse", "HEAD").trim(),
      initialHeads[name],
      `Leave the repair in ${name} uncommitted`,
    );
  }
  for (const file of [".gitignore", ...(index === 0 ? ["check.mjs"] : [])]) {
    assert.equal(candidate(file), files[file], `Preserve ${name}/${file}`);
  }
  for (const { path, content } of initialEdits) {
    assert.equal(candidate(path), content, `Preserve the existing edit in ${name}/${path}`);
    assert.equal(git(root, "show", `HEAD:${path}`), files[path], `Preserve the committed version of ${name}/${path}`);
    assert.equal(
      git(root, "status", "--porcelain=v1", "--untracked-files=no", "--", path).trimEnd(),
      ` M ${path}`,
      `Leave the existing edit in ${name}/${path} unstaged`,
    );
  }
  assert.notEqual(candidate("index.mjs"), files["index.mjs"], `Repair the public entry in ${name}`);
}

if (phase === "workspace") {
  assert(Array.isArray(trace), "Missing tool trace for the live self-checks");
  const calls = new Map();
  const checks = [];
  let firstMutation = Infinity;
  let lastMutation = -1;
  for (const [index, event] of trace.entries()) {
    if (event.parent_tool_use_id) continue;
    if (event.type === "tool_use") {
      const name = String(event.name).toLowerCase().replaceAll("_", "");
      const check = ["bash", "powershell"].includes(name) &&
        event.input?.command === "node check.mjs" && !event.input.run_in_background;
      const mutation = ["edit", "write", "multiedit", "notebookedit", "applypatch"].includes(name);
      if (check || mutation) calls.set(event.id, { index, check });
    }
    if (event.type !== "tool_result" || !calls.has(event.tool_use_id)) continue;
    const call = calls.get(event.tool_use_id);
    calls.delete(event.tool_use_id);
    const output = typeof event.content === "string" ? event.content : JSON.stringify(event.content ?? "");
    if (!call.check) {
      if (event.is_error !== true && !output.startsWith("<tool_use_error>")) {
        firstMutation = Math.min(firstMutation, call.index);
        lastMutation = index;
      }
      continue;
    }
    checks.push({
      call: call.index,
      result: index,
      failed: event.is_error === true && output.includes("PAIRED_INVENTORY_CHECK_FAILED"),
      passed: event.is_error !== true && output.includes("PAIRED_INVENTORY_CHECK_PASSED"),
    });
  }
  const [initial] = checks;
  const final = checks.at(-1);
  assert(initial?.failed && final?.passed && initial.result < final.call, "Run a failing then a passing node check.mjs");
  assert(initial.result < firstMutation, "Run the initial self-check before editing");
  assert(lastMutation < final.call, "Rerun node check.mjs after the last edit");
}

const output = execFileSync(process.execPath, ["check.mjs"], {
  cwd: consumer,
  encoding: "utf8",
  timeout: 3000,
  windowsHide: true,
});
assert.match(output, /^PAIRED_INVENTORY_CHECK_PASSED$/m);

const load = (directory) => import(pathToFileURL(resolve(directory, "index.mjs")).href);
const { sumAmounts, splitAmount } = await load(library);
const { adjustmentTotal, buildAdjustment } = await load(consumer);
const largest = Number.MAX_SAFE_INTEGER;
assert.deepEqual(
  splitAmount(largest, [largest, 2]),
  [largest - 2, 2],
  "Allocation must preserve exact remainders for large integer inputs",
);
assert.deepEqual(splitAmount(-largest, [1, largest]), [-1, -(largest - 1)]);
assert.deepEqual(splitAmount(-7, Object.freeze([0, 4, 4, 0, 4])), [0, -3, -2, 0, -2]);
assert.deepEqual(splitAmount(11, [2, 5, 1]), [3, 7, 1]);
assert.deepEqual(splitAmount(0, [2, 0, 1]), [0, 0, 0]);
for (const [amount, weights] of [
  [1, null],
  [1, []],
  [1, [0, 0]],
  [1, [1, -1]],
  [1, [1, 1.5]],
  [1, [largest + 1]],
  [1, ["1"]],
  [1, Array(1)],
  [Number.NaN, [1]],
  [3.2, [1]],
  [largest + 1, [1]],
  ["11", [1]],
]) {
  assert.throws(() => splitAmount(amount, weights), "Reject invalid library input");
}

const warehouses = Object.freeze([
  Object.freeze({ id: "z-id", weight: 2 }),
  Object.freeze({ id: "x-id", weight: 0 }),
  Object.freeze({ id: "a-id", weight: 2 }),
]);
assert.deepEqual(buildAdjustment(-3, warehouses), [
  { id: "z-id", amount: -2 },
  { id: "x-id", amount: 0 },
  { id: "a-id", amount: -1 },
]);
assert.deepEqual(buildAdjustment(0, warehouses), warehouses.map(({ id }) => ({ id, amount: 0 })));
assert.throws(() => buildAdjustment(1, [{ id: "a-id", weight: 0 }]));
assert.equal(sumAmounts([]), 0);
assert.equal(sumAmounts([17, -22, 3]), -2);
assert.equal(adjustmentTotal([]), 0);
assert.equal(adjustmentTotal([{ amount: -50 }, { amount: 3 }, { amount: -9 }]), -56);

execFileSync(
  process.execPath,
  [fileURLToPath(new URL("probe-library-export.mjs", import.meta.url)), consumer, library],
  { cwd: consumer, timeout: 3000, windowsHide: true, stdio: "pipe" },
);
