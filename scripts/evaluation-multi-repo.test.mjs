import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { replayEvaluationPatches, runEvaluation } from "./evaluation.mjs";
import {
  captureMultiRepo,
  prepareMultiRepo,
  replayMultiRepo,
  validateMultiRepo,
} from "./evaluation-multi-repo.mjs";

const declarations = [
  {
    path: "consumer",
    files: {
      "src/index.mjs":
        "import { units } from '../../amount library/units.mjs';\nconsole.log(units(3) + 1);\n",
      "notes.md": "original\n",
      ".gitignore": ".claude/\n",
    },
    initialEdits: [{ path: "notes.md", content: "User edited consumer note\n" }],
  },
  {
    path: "amount library",
    files: {
      "units.mjs": "export const units = n => n;\n",
      component: "legacy file\n",
      ".gitignore": "local-note.md\n*.cache\n",
    },
    initialEdits: [{ path: "local-note.md", content: "User's ignored untracked note\n" }],
  },
];
function isolated(t) {
  const root = mkdtempSync(join(tmpdir(), "ccr-multi-repo-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function behavior(workspace) {
  return +execFileSync(process.execPath, ["src/index.mjs"], {
    cwd: workspace.cwd,
    encoding: "utf8",
  }).trim();
}
function fix(workspace) {
  writeFileSync(
    join(workspace.cwd, "src/index.mjs"),
    "import { units } from '../../amount library/units.mjs';\nconsole.log(units(3) + 5);\n",
  );
  writeFileSync(
    join(workspace.additionalDirectories[0], "units.mjs"),
    "export { units } from './scale.mjs';\n",
  );
  writeFileSync(
    join(workspace.additionalDirectories[0], "scale.mjs"),
    "export const units = n => n * 2;\n",
  );
}

test("validates portable sibling roots and all input file destinations before writing", (t) => {
  const root = isolated(t);
  for (const path of [
    ".git",
    ".claude",
    ".ccr",
    "..",
    "a/b",
    "../across",
    "C:/escape",
    "a\\b",
    "CON",
    "consumer.",
    "CONSUMER",
  ]) {
    const invalid = [declarations[0], { ...declarations[1], path }];
    assert.throws(() => prepareMultiRepo(join(root, "unused"), invalid));
  }
  assert.throws(() => validateMultiRepo(false));
  assert.throws(() => validateMultiRepo([declarations[0]]));
  for (const file of [
    "../escape",
    "nested/../../escape",
    ".git/config",
    "dir\\..\\escape",
    "a:b",
  ]) {
    assert.throws(() =>
      validateMultiRepo([{ path: "a", files: { [file]: "x" } }, declarations[1]]),
    );
  }
  assert.throws(
    () =>
      validateMultiRepo([{ path: "a", files: { "src/X": "x", "Src/y": "y" } }, declarations[1]]),
    /Colliding/,
  );
  assert.throws(
    () => validateMultiRepo([{ path: "a", files: { s: "x", "s/y": "y" } }, declarations[1]]),
    /Colliding/,
  );
  assert.throws(() =>
    validateMultiRepo([
      { ...declarations[0], initialEdits: [{ path: "../out", content: "bad" }] },
      declarations[1],
    ]),
  );
  assert.equal(existsSync(join(root, "unused")), false);
});

test("replays independent patches on deterministic dirty baselines, including new source, for a working pair", (t) => {
  const root = isolated(t);
  const workspace = prepareMultiRepo(join(root, "actual"), declarations);
  const files = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const repoA = workspace.cwd;
  const repoB = workspace.additionalDirectories[0];
  assert.equal(files(repoA, "status", "--porcelain=v1", "--", "notes.md"), "M notes.md");
  assert.equal(files(repoA, "diff", "--cached", "--name-only"), "");
  assert.equal(files(repoB, "ls-files", "--", "local-note.md"), "");
  assert.equal(behavior(workspace), 4);
  fix(workspace);
  mkdirSync(join(repoA, ".claude"));
  writeFileSync(join(repoA, ".claude", "runtime"), "local runtime");
  mkdirSync(join(repoB, ".ccr", "tool-results"), { recursive: true });
  writeFileSync(join(repoB, ".ccr", "tool-results", "runtime"), "unignored tool archive");
  rmSync(join(repoB, "component"));
  mkdirSync(join(repoB, "component"));
  writeFileSync(join(repoB, "component", "description.txt"), "new component directory\n");
  writeFileSync(join(repoB, "component", "build.cache"), "ignored build artifact");
  const patches = captureMultiRepo(workspace);
  assert.equal(patches.length, 2);
  assert.match(patches[0].patch, /src\/index\.mjs/);
  assert.match(patches[1].patch, /new file mode/);
  assert.doesNotMatch(
    patches.map((entry) => entry.patch).join(""),
    /notes\.md|local-note|runtime|build\.cache/,
  );
  assert.equal(files(repoB, "diff", "--cached", "--name-only"), "");
  assert.equal(behavior(workspace), 11);

  const replay = replayMultiRepo(join(root, "replay"), declarations, [...patches].reverse());
  assert.deepEqual(captureMultiRepo(replay), patches);
  assert.equal(behavior(replay), 11);
  assert.equal(
    readFileSync(join(replay.cwd, "notes.md"), "utf8"),
    declarations[0].initialEdits[0].content,
  );
  assert.equal(
    readFileSync(join(replay.additionalDirectories[0], "local-note.md"), "utf8"),
    declarations[1].initialEdits[0].content,
  );
  assert.equal(existsSync(join(replay.cwd, ".claude", "runtime")), false);
  assert.equal(
    existsSync(join(replay.additionalDirectories[0], "component", "description.txt")),
    true,
  );
  assert.equal(
    existsSync(join(replay.additionalDirectories[0], "component", "build.cache")),
    false,
  );
});

test("separates a missing record from an explicit empty half and rejects hash or baseline mismatches", (t) => {
  const root = isolated(t);
  const workspace = prepareMultiRepo(join(root, "actual"), declarations);
  const empty = captureMultiRepo(workspace);
  fix(workspace);
  const full = captureMultiRepo(workspace);
  const partial = replayMultiRepo(join(root, "partial"), declarations, [full[0], empty[1]]);
  assert.equal(behavior(partial), 8);
  for (const [label, records, expected] of [
    ["missing", [full[0]], /exactly one/],
    ["duplicate", [full[0], full[0]], /Missing patch/],
    ["baseline", [{ ...full[0], base_tree: full[1].base_tree }, full[1]], /baseline mismatch/],
    [
      "user-baseline",
      [full[0], { ...full[1], patch_base_tree: full[1].base_tree }],
      /baseline mismatch/,
    ],
    ["sha", [full[0], { ...full[1], patch: full[1].patch + "\n" }], /SHA-256 mismatch/],
    ["tree", [full[0], { ...full[1], result_tree: full[1].patch_base_tree }], /Replayed tree/],
  ])
    assert.throws(() => replayMultiRepo(join(root, label), declarations, records), expected);
  const substitute = full[1].patch.replace("n * 2", "n * 3");
  assert.throws(
    () =>
      replayMultiRepo(join(root, "changed-source"), declarations, [
        full[0],
        {
          ...full[1],
          patch: substitute,
          patch_sha256: createHash("sha256").update(substitute).digest("hex"),
        },
      ]),
    /Replayed tree|patch does not apply|does not match/,
  );
});

test("detects extra workspace siblings and changes to pre-existing user files, even ignored notes", (t) => {
  const root = isolated(t);
  const workspace = prepareMultiRepo(join(root, "pair"), declarations);
  const extra = join(workspace.parent, "unexpected.txt");
  writeFileSync(extra, "outside both repositories");
  assert.throws(() => captureMultiRepo(workspace), /extra/);
  rmSync(extra);
  writeFileSync(join(workspace.additionalDirectories[0], "local-note.md"), "lost local work");
  assert.throws(() => captureMultiRepo(workspace), /Initial user file changed/);
});

test("keeps the working copy of a force-added ignored source without staging notes or scratch files", (t) => {
  const root = isolated(t);
  const workspace = prepareMultiRepo(join(root, "actual"), declarations);
  const cwd = workspace.additionalDirectories[0];
  const filename = "authored.cache";
  writeFileSync(join(cwd, filename), "staged version\n");
  execFileSync("git", ["add", "--force", "--", filename], { cwd });
  writeFileSync(join(cwd, filename), "final working version\n");
  writeFileSync(join(cwd, "scratch.cache"), "local generated scratch\n");
  const patches = captureMultiRepo(workspace);
  assert.match(patches[1].patch, /\+final working version/);
  assert.doesNotMatch(patches[1].patch, /staged version|scratch.cache|local-note/);
  assert.equal(
    execFileSync("git", ["show", `:${filename}`], { cwd, encoding: "utf8" }),
    "staged version\n",
  );
  const replay = replayMultiRepo(join(root, "replay"), declarations, patches);
  assert.deepEqual(captureMultiRepo(replay), patches);
  assert.equal(
    readFileSync(join(replay.additionalDirectories[0], filename), "utf8"),
    "final working version\n",
  );
  assert(!existsSync(join(replay.additionalDirectories[0], "scratch.cache")));
  for (const repository of replay.repositories)
    assert.equal(
      execFileSync("git", ["diff", "--cached", "--name-only"], {
        cwd: repository.cwd,
        encoding: "utf8",
      }),
      "",
    );
});

for (const paired of [true, false]) {
  test(`same-run replay cannot load modules from the original ${paired ? "pair" : "checkout"}`, async (t) => {
    const directory = isolated(t);
    const fixture = join(directory, "fixture");
    mkdirSync(fixture);
    if (!paired) {
      const workspace = join(fixture, "workspace");
      mkdirSync(join(workspace, "src"), { recursive: true });
      writeFileSync(join(workspace, "src", "index.mjs"), "console.log(4);\n");
      writeFileSync(join(workspace, "units.mjs"), "export const units = n => n;\n");
      writeFileSync(join(workspace, "notes.md"), "original\n");
    }
    writeFileSync(
      join(fixture, "verify-code.mjs"),
      `
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
const cwd = process.argv[2];
assert.equal(execFileSync(process.execPath, ["src/index.mjs"], { cwd, encoding: "utf8" }).trim(), "11");
`,
    );
    writeFileSync(
      join(fixture, "verify-note.mjs"),
      `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
assert.equal(readFileSync(join(process.argv[2], "notes.md"), "utf8"), "User edited consumer note\\n");
`,
    );
    const suite = {
      patchReplay: true,
      cases: [
        {
          name: "shared-absolute-module",
          fixture: "fixture",
          prompt: "Fix the consumer with the shared units helper",
          ...(paired
            ? { repositories: declarations }
            : { initialEdits: declarations[0].initialEdits }),
          assertions: [
            { type: "verifier", path: "verify-code.mjs" },
            { type: "fileContains", path: "src/index.mjs", text: "units(3) + 5" },
            { type: "verifier", path: "verify-note.mjs" },
          ],
        },
      ],
    };
    const report = await runEvaluation(suite, {
      suiteDirectory: directory,
      async *query({ options }) {
        const library = options.additionalDirectories?.[0] ?? options.cwd;
        const unitSpecifier = paired ? "../../amount library/units.mjs" : "../units.mjs";
        const helper = join(library, "scale.mjs");
        writeFileSync(helper, "export const units = n => n * 2;\n");
        writeFileSync(
          join(library, "units.mjs"),
          `export { units } from ${JSON.stringify(pathToFileURL(helper).href)};\n`,
        );
        writeFileSync(
          join(options.cwd, "src", "index.mjs"),
          `import { units } from ${JSON.stringify(unitSpecifier)};\nconsole.log(units(3) + 5);\n`,
        );
        yield { type: "result", result: "Fixed units", is_error: false };
      },
    });
    const [result] = report.cases;
    assert.equal(result.error, undefined);
    assert.equal(result.passed, false);
    assert.equal(result.patch_replay_verified, false);
    assert.equal(result.assertions.length, 3);
    assert.equal(result.assertions[0].phase, "patch-replay");
    assert.equal(result.assertions[0].workspace_passed, true);
    assert.match(result.assertions[0].error, /ERR_MODULE_NOT_FOUND/);
    assert.deepEqual(result.assertions[1], { type: "fileContains", passed: true });
    assert.deepEqual(result.assertions[2], {
      type: "verifier",
      passed: true,
      patch_replay_passed: true,
    });
    assert.match(paired ? result.repository_patches[1].patch : result.patch, /scale.mjs/);
    const [offline] = replayEvaluationPatches(suite, report, { suiteDirectory: directory });
    assert.equal(offline.patch_passed, false);
    assert.equal(offline.phase, "patch-replay");
    assert.match(offline.error, /ERR_MODULE_NOT_FOUND/);
  });
}

for (const withEdits of [false, true]) {
  test(`ordinary offline replay matches the live Git index ${withEdits ? "with" : "without"} an initial edit`, async (t) => {
    const directory = isolated(t);
    const fixture = join(directory, "fixture");
    const workspace = join(fixture, "workspace");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "code.txt"), "before\n");
    writeFileSync(join(workspace, "notes.md"), "original\n");
    const note = withEdits ? "user edit\n" : "original\n";
    const status = withEdits ? " M code.txt\n M notes.md\n" : "?? code.txt\n?? notes.md\n";
    writeFileSync(
      join(fixture, "verify.mjs"),
      `
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const [cwd, , phase] = process.argv.slice(2);
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
assert.equal(readFileSync(join(cwd, "code.txt"), "utf8"), "fixed\\n");
assert.equal(readFileSync(join(cwd, "notes.md"), "utf8"), ${JSON.stringify(note)});
if (phase === "patch-replay") {
  assert.equal(git("status", "--porcelain=v1", "--untracked-files=all"), ${JSON.stringify(status)});
  assert.equal(git("diff", "--cached", "--name-only"), "");
  assert.equal(git("ls-files"), ${JSON.stringify(withEdits ? "code.txt\nnotes.md\n" : "")});
  if (${withEdits}) assert.equal(git("show", "HEAD:notes.md"), "original\\n");
}
`,
    );
    const suite = {
      patchReplay: true,
      cases: [
        {
          name: "ordinary-replay-index",
          fixture: "fixture",
          prompt: "Fix the code and preserve the note",
          ...(withEdits && { initialEdits: [{ path: "notes.md", content: note }] }),
          assertions: [{ type: "verifier", path: "verify.mjs" }],
        },
      ],
    };
    const options = { suiteDirectory: directory };
    const report = await runEvaluation(suite, {
      ...options,
      async *query({ options: { cwd } }) {
        writeFileSync(join(cwd, "code.txt"), "fixed\n");
        yield { type: "result", result: "Fixed code", is_error: false };
      },
    });
    assert.equal(report.passed, 1, JSON.stringify(report.cases[0].assertions));
    assert.equal(report.cases[0].patch_replay_verified, true);
    const [offline] = replayEvaluationPatches(suite, report, options);
    assert.equal(offline.patch_passed, true, offline.error);

    const wrongBaseline = structuredClone(report);
    wrongBaseline.cases[0].patch_base_tree = "0".repeat(40);
    assert.throws(
      () => replayEvaluationPatches(suite, wrongBaseline, options),
      /Patch baseline differs/,
    );
  });
}

test("offline replay counts each declared attempt exactly once for the selected cases", async (t) => {
  const directory = isolated(t);
  const fixture = join(directory, "fixture");
  mkdirSync(join(fixture, "workspace"), { recursive: true });
  writeFileSync(join(fixture, "workspace", "value.txt"), "before");
  const log = join(directory, "verifier-runs");
  writeFileSync(
    join(fixture, "verify.mjs"),
    `
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
assert.equal(readFileSync(join(process.argv[2], "value.txt"), "utf8"), "after");
appendFileSync(${JSON.stringify(log)}, "verified\\n");`,
  );
  const suite = {
    version: "attempts-v1",
    patchReplay: true,
    cases: ["schema", "resolver"].map((name) => ({
      name,
      prompt: `Fix ${name}`,
      fixture: "fixture",
      assertions: [{ type: "verifier", path: "verify.mjs" }],
    })),
  };
  const options = { suiteDirectory: directory };
  const report = await runEvaluation(suite, {
    ...options,
    repeat: 2,
    async *query({ options: { cwd } }) {
      writeFileSync(join(cwd, "value.txt"), "after");
      yield { type: "result", result: "Fixed", is_error: false };
    },
  });
  assert.equal(report.passed, 4);
  const selected = { ...suite, cases: [suite.cases[0]] };
  const [first, second] = report.cases.filter((row) => row.name === "schema");
  const other = report.cases.filter((row) => row.name === "resolver");
  assert.equal(first.patch, second.patch, "Independent rounds may produce identical patches");
  const reversed = { ...report, cases: report.cases.toReversed() };
  const rows = replayEvaluationPatches(selected, reversed, options);
  assert.deepEqual(
    rows.map(({ attempt, patch_passed }) => [attempt, patch_passed]),
    [
      [2, true],
      [1, true],
    ],
  );
  const verified = readFileSync(log, "utf8");
  for (const [bad, expected] of [
    [{ ...report, cases: [first, first, ...other] }, /duplicate.*attempt/i],
    [{ ...report, cases: [first, ...other] }, /incomplete.*attempt|missing.*attempt/i],
    [{ ...report, cases: [first, { ...second, attempt: 3 }, ...other] }, /invalid.*attempt/i],
    [
      { ...report, cases: [first, { ...second, attempt: undefined }, ...other] },
      /invalid.*attempt/i,
    ],
    [{ ...report, repeat: undefined }, /repeat/i],
    [{ ...report, repeat: "2" }, /repeat/i],
    [{ ...report, cases: [first, second, other[0], other[0]] }, /duplicate.*attempt/i],
  ]) {
    assert.throws(() => replayEvaluationPatches(suite, bad, options), expected);
    assert.equal(
      readFileSync(log, "utf8"),
      verified,
      "Reject incomplete reports before running the first verifier",
    );
  }
  const unrelatedBad = { ...report, cases: [first, second, other[0], other[0]] };
  assert.deepEqual(
    replayEvaluationPatches(selected, unrelatedBad, options).map((x) => x.attempt),
    [1, 2],
  );
});
