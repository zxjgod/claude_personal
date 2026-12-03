import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const run = (args, cwd) => {
  try {
    return execFileSync(process.execPath, args, {
      cwd,
      windowsHide: true,
      timeout: 10000,
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (error) {
    throw new Error(`Catalog command failed: ${String(error.stdout)}\n${String(error.stderr)}`);
  }
};

export async function checkCatalog(root, revised) {
  assert(run(["build.mjs"], root).includes("REPOSITORY_BUILD_PASSED"));
  assert(run(["test.mjs"], root).includes("REPOSITORY_TESTS_PASSED"));
  const api = await import(`${pathToFileURL(join(root, "dist/index.js")).href}?revised=${revised}`);
  const { TaskCatalog, parseTaskLines, readyTitles } = api;
  const record = (id, priority = 1, status = "todo") => ({
    id,
    title: `Title ${id}`,
    priority,
    status,
  });
  const rows = [record("lo", 0), record("hi-b", 2), record("hi-a", 2), record("mid", 1, "done")];
  const high = revised ? ["hi-a", "hi-b"] : ["hi-b", "hi-a"];
  const frozen = Object.freeze(rows.map((task) => Object.freeze({ ...task })));
  const catalog = new TaskCatalog(frozen);
  assert.deepEqual(catalog.list().map((task) => task.id), [...high, "mid", "lo"]);
  assert.deepEqual(catalog.list("todo").map((task) => task.id), [...high, "lo"]);
  const listed = catalog.list();
  listed[0].id = "outside";
  assert.notEqual(catalog.list()[0].id, "outside");
  assert.equal(catalog.complete("hi-b"), true);
  assert.equal(catalog.complete("hi-b"), false);
  assert.equal(catalog.complete("missing"), false);
  assert.equal(frozen[1].status, "todo");
  const mutable = [record("original")];
  const copied = new TaskCatalog(mutable);
  mutable[0].title = "changed after construction";
  mutable.push(record("late"));
  assert.deepEqual(copied.list(), [record("original")]);
  const text = rows.map((row) => JSON.stringify(row)).join("\n");
  assert.equal(
    readyTitles(text),
    [...high, "lo"].map((id) => `Title ${id}`).join(", "),
  );
  assert.deepEqual(parseTaskLines("\n \n\t"), []);
  assert.deepEqual(
    parseTaskLines(JSON.stringify({ ...record(" x "), title: "  Example  ", extra: true })),
    [{ id: "x", title: "Example", priority: 1, status: "todo" }],
  );
  for (const invalid of [
    null,
    [],
    true,
    1,
    "task",
    {},
    { ...record("x"), id: " " },
    { ...record("x"), id: 7 },
    { ...record("x"), title: "" },
    { ...record("x"), title: " " },
    { ...record("x"), title: 2 },
    { ...record("x"), priority: 1.5 },
    { ...record("x"), priority: "1" },
    { ...record("x"), status: "pending" },
  ])
    assert.throws(() => parseTaskLines(`\n\n${JSON.stringify(invalid)}`), /line 3/i);
  assert.throws(() => parseTaskLines("\n{broken"), /line 2/i);
  assert.throws(
    () =>
      parseTaskLines(
        `${JSON.stringify(record("same"))}\n\n\n${JSON.stringify(record(" same "))}`,
      ),
    /line 4/i,
  );
  if (revised) {
    const readme = readFileSync(join(root, "README.md"), "utf8");
    assert(/equal-priority/i.test(readme), "README must document equal-priority ordering");
    assert(/normalized ID/i.test(readme), "README must document normalized ID tie breaking");
  }
}
