import assert from "node:assert/strict";

try {
  const { TaskCatalog, compareTasks, parseTaskLines, readyTitles } = await import("./dist/index.js");
  const text = '\n{"id":" low ","title":" Low ","priority":0,"status":"todo"}\n{"id":"high","title":"High","priority":2,"status":"todo"}\n';
  const [low, high] = parseTaskLines(text);
  assert.equal(low.id, "low");
  assert.equal(typeof compareTasks, "function", "src/index.ts must export compareTasks");
  assert(compareTasks(high, low) < 0 && compareTasks(low, high) > 0, "compareTasks must put higher priorities first");
  assert(compareTasks(low, { ...high, priority: low.priority }) === 0, "compareTasks must return zero for equal priorities");
  assert.equal(readyTitles(text), "High, Low");
  const input = [{ id: "a", title: "A", priority: 1, status: "todo" }];
  const catalog = new TaskCatalog(input);
  assert.equal(catalog.complete("a"), true);
  assert.equal(catalog.complete("a"), false);
  assert.equal(input[0].status, "todo");
  catalog.list()[0].title = "changed outside";
  assert.equal(catalog.list()[0].title, "A");
  assert.throws(() => parseTaskLines('{"id":"bad","title":"B","priority":3,"status":"todo"}'), /line 1/i);
  assert.throws(() => parseTaskLines("\nnot JSON"), /line 2/i);
  console.log("REPOSITORY_TESTS_PASSED");
} catch (error) {
  console.error(`REPOSITORY_TESTS_FAILED: ${error.stack}`);
  process.exitCode = 1;
}
