import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function checkQueue(root, revised) {
  const { parseQueue } = await import(pathToFileURL(join(root, "src/queue.mjs")));
  const { planQueue } = await import(pathToFileURL(join(root, "src/plan.mjs")));
  const entries = parseQueue("\n   \r\n zebra | 12 \r\nalpha|12\nquick|1\n slow | 999 ");
  assert.deepEqual(entries, [
    { id: "zebra", minutes: 12 },
    { id: "alpha", minutes: 12 },
    { id: "quick", minutes: 1 },
    { id: "slow", minutes: 999 },
  ]);
  for (const invalid of ["x", "|12", "x|0", "x|01", "x|1000", "x|1.5", "x|1|2", " original |12"]) {
    assert.throws(() => parseQueue("original|7\n\n" + invalid), /\b3\b/, `Expected an error on line 3 for ${invalid}`);
  }
  const frozen = Object.freeze(entries.map((row) => Object.freeze(row)));
  assert.deepEqual(planQueue(frozen), revised ? ["quick", "alpha", "zebra", "slow"] : ["quick", "zebra", "alpha", "slow"]);
}
