// ============================================================
// Tests: Core Tools
// ============================================================

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpeculationCache } from "../speculation.js";
import { executeSingleTool } from "../tool-executor.js";
import { ResearchReadTool } from "../tools/core/read.js";
import {
  BashTool,
  bashCommandIsReadOnly,
  EditTool,
  GlobTool,
  GrepTool,
  powershellCommandIsReadOnly,
  ReadTool,
  WriteTool,
} from "../tools/index.js";
import type { ToolContext } from "../types.js";

// The cross-layer suite at the bottom drives executeSingleTool, which writes
// audit entries — keep those off the real disk.
vi.mock("../audit-log.js", () => ({
  logBashOperation: vi.fn(async () => {}),
  logFileOperation: vi.fn(async () => {}),
  logToolExecution: vi.fn(async () => {}),
}));

let tmpDir: string;
let ctx: ToolContext;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-test-"));
  ctx = {
    workspaceRoot: tmpDir,
    sessionId: path.basename(tmpDir),
    permissionMode: "default",
  };
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// --- Read Tool ---

describe("ReadTool", () => {
  it("should read a file with line numbers", async () => {
    const filePath = path.join(tmpDir, "test.txt");
    fs.writeFileSync(filePath, "line1\nline2\nline3");

    const result = await ReadTool.call({ filePath: "test.txt" }, ctx);

    expect(result.error).toBeUndefined();
    expect(result.content).toContain("   1: line1");
    expect(result.content).toContain("   2: line2");
    expect(result.content).toContain("   3: line3");
  });

  it("should return error for non-existent file", async () => {
    const result = await ReadTool.call({ filePath: "nonexistent.txt" }, ctx);
    expect(result.error).toContain("File not found");
  });

  it("should detect binary files", async () => {
    const filePath = path.join(tmpDir, "binary.bin");
    const buf = Buffer.alloc(100);
    buf[50] = 0; // null byte
    fs.writeFileSync(filePath, buf);

    const result = await ReadTool.call({ filePath: "binary.bin" }, ctx);
    expect(result.content).toContain("[Binary file:");
  });

  it("should support offset and limit", async () => {
    const filePath = path.join(tmpDir, "lines.txt");
    const lines = Array.from({ length: 100 }, (_, i) => `line${i + 1}`);
    fs.writeFileSync(filePath, lines.join("\n"));

    const result = await ReadTool.call({ filePath: "lines.txt", offset: 10, limit: 5 }, ctx);

    expect(result.content).toContain("line10");
    expect(result.content).toContain("line14");
    expect(result.content).not.toContain("line5");
  });

  it.each([
    "buffered",
    "streamed",
  ])("pages dense %s research results at complete UTF-8 lines", async (mode) => {
    const filePath = path.join(tmpDir, "research.txt");
    const rows = Array.from({ length: 10 }, (_, i) => `${i + 1} ${"文".repeat(1000)}`);
    fs.writeFileSync(filePath, rows.join("\r\n"));
    if (mode === "streamed") fs.appendFileSync(filePath, `\r\n${"z".repeat(11 * 1024 * 1024)}`);
    const first = await ResearchReadTool.call({ filePath, offset: 2, limit: 8 }, ctx);
    expect(first.metadata?.linesRead).toBe(4);
    expect(first.content).toContain(`   5: ${rows[4]}\n[Use offset 6 to continue.]`);
    const next = await ResearchReadTool.call({ filePath, offset: 6, limit: 2 }, ctx);
    expect(next.content).toContain(`   6: ${rows[5]}\n   7: ${rows[6]}`);
    expect(next.metadata?.linesRead).toBe(2);
    const column = await ResearchReadTool.call({ filePath, offset: 6, column: 1001 }, ctx);
    expect(column.content).toBe("   6:1001: 文文");
    expect((await ReadTool.call({ filePath, offset: 2, limit: 8 }, ctx)).metadata?.linesRead).toBe(
      8,
    );
  });

  it("should reject directory reads", async () => {
    const dirPath = path.join(tmpDir, "subdir");
    fs.mkdirSync(dirPath);

    const result = await ReadTool.call({ filePath: "subdir" }, ctx);
    expect(result.error).toContain("directory");
  });
});

// --- Write Tool ---

describe("WriteTool", () => {
  it("bounds the display snapshot while preserving the full file and model result", async () => {
    const content = Array.from({ length: 30 }, (_, i) => `// line ${i}: ${"x".repeat(500)}`).join(
      "\n",
    );
    const result = await WriteTool.call({ filePath: "preview.ts", content }, ctx);
    expect(result.error).toBeUndefined();
    expect(result.metadata?.codePreview?.text.length).toBeLessThanOrEqual(4000);
    expect(result.metadata?.codePreview?.totalLines).toBe(30);
    expect(result.metadata?.codePreview?.truncated).toBe(true);
    expect(result.content).not.toContain("// line");
    expect(fs.readFileSync(path.join(tmpDir, "preview.ts"), "utf8")).toBe(content);
  });

  it("should create a new file", async () => {
    const result = await WriteTool.call({ filePath: "newfile.txt", content: "hello world" }, ctx);
    expect(result.error).toBeUndefined();
    expect(result.content).toContain("Created");

    const exists = fs.existsSync(path.join(tmpDir, "newfile.txt"));
    expect(exists).toBe(true);
  });

  it("should overwrite an existing file", async () => {
    const filePath = path.join(tmpDir, "existing.txt");
    fs.writeFileSync(filePath, "old content");

    // The read-before-write gate requires reading the file first.
    await ReadTool.call({ filePath: "existing.txt" }, ctx);

    const result = await WriteTool.call({ filePath: "existing.txt", content: "new content" }, ctx);
    expect(result.content).toContain("Updated");

    const content = fs.readFileSync(filePath, "utf-8");
    expect(content).toBe("new content");
  });

  it("should refuse to overwrite a file that was never read", async () => {
    const filePath = path.join(tmpDir, "unseen.txt");
    fs.writeFileSync(filePath, "old content");

    const result = await WriteTool.call({ filePath: "unseen.txt", content: "new content" }, ctx);
    expect(result.error).toBeDefined();

    const content = fs.readFileSync(filePath, "utf-8");
    expect(content).toBe("old content");
  });

  it("keeps hard-linked names on the same file after writing", async () => {
    const file = path.join(tmpDir, "target.txt");
    const link = path.join(tmpDir, "linked.txt");
    fs.writeFileSync(file, "old");
    fs.linkSync(file, link);
    await ReadTool.call({ filePath: file }, ctx);

    const result = await WriteTool.call({ filePath: file, content: "updated" }, ctx);
    expect(result.error).toBeUndefined();
    expect(fs.readFileSync(link, "utf8")).toBe("updated");
    expect(fs.statSync(file).nlink).toBe(2);
  });

  it.skipIf(process.platform === "win32")(
    "preserves executable bits when replacing a file",
    async () => {
      const file = path.join(tmpDir, "tool.sh");
      fs.writeFileSync(file, "echo old\n");
      fs.chmodSync(file, 0o751);
      await ReadTool.call({ filePath: file }, ctx);

      const result = await WriteTool.call({ filePath: file, content: "echo updated\n" }, ctx);
      expect(result.error).toBeUndefined();
      expect(fs.statSync(file).mode & 0o777).toBe(0o751);
    },
  );

  it("should create parent directories", async () => {
    const result = await WriteTool.call(
      { filePath: "deep/nested/dir/file.txt", content: "deep" },
      ctx,
    );
    expect(result.error).toBeUndefined();

    const filePath = path.join(tmpDir, "deep", "nested", "dir", "file.txt");
    expect(fs.existsSync(filePath)).toBe(true);
  });
});

// --- Edit Tool ---

describe("EditTool", () => {
  it("should perform exact replacement", async () => {
    const filePath = path.join(tmpDir, "edit.txt");
    fs.writeFileSync(filePath, "const x = 1;\nconst y = 2;");

    await ReadTool.call({ filePath: "edit.txt" }, ctx);
    const result = await EditTool.call(
      {
        filePath: "edit.txt",
        old_string: "const x = 1;",
        new_string: "const x = 42;",
      },
      ctx,
    );

    expect(result.error).toBeUndefined();
    expect(result.content).toContain("Edit applied");

    const content = fs.readFileSync(filePath, "utf-8");
    expect(content).toContain("const x = 42;");
  });

  it("edit diff reflects moved/duplicated lines (LCS, not set membership)", async () => {
    // 16.6: the old diff judged lines by set membership, so a moved line
    // (present in both old and new) was invisible and a duplicate was counted
    // once. The LCS diff must surface the actual edit.
    const filePath = path.join(tmpDir, "moved.txt");
    // Two identical lines then a unique line; swap their visual order by
    // editing the unique line in place — the LCS should show a +/- pair for
    // the changed line, not drop it.
    fs.writeFileSync(filePath, "alpha\nbeta\ngamma");
    await ReadTool.call({ filePath: "moved.txt" }, ctx);
    const result = await EditTool.call(
      {
        filePath: "moved.txt",
        old_string: "beta",
        new_string: "beta-changed",
      },
      ctx,
    );
    expect(result.error).toBeUndefined();
    // The changed line must appear as both a removal and an addition.
    expect(result.content).toContain("- beta");
    expect(result.content).toContain("+ beta-changed");
    // Unchanged lines must NOT be marked as changed.
    expect(result.content).not.toContain("- alpha");
    expect(result.content).not.toContain("+ alpha");
  });

  it("should reject non-unique matches", async () => {
    const filePath = path.join(tmpDir, "dup.txt");
    fs.writeFileSync(filePath, "log('a');\nlog('b');");

    await ReadTool.call({ filePath: "dup.txt" }, ctx);
    const result = await EditTool.call(
      {
        filePath: "dup.txt",
        old_string: "log",
        new_string: "console.log",
      },
      ctx,
    );

    expect(result.error).toContain("Found 2 matches");
  });

  it("keeps a unique anchor for a local edit without resending surrounding lines", async () => {
    const file = path.join(tmpDir, "README.md");
    const original = "# Modules\r\nCurrent: src/legacy.ts\r\nHistory: src/legacy.ts\r\n";
    fs.writeFileSync(file, original);
    const edit = (old_string: string, new_string: string) =>
      EditTool.call({ filePath: "README.md", old_string, new_string }, ctx);
    await ReadTool.call({ filePath: "README.md" }, ctx);
    const tooShort = await edit("src/legacy.ts", "src/task-model.ts");
    expect(tooShort.error).toContain("Found 2 matches");
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    const anchored = await edit("Current: src/legacy.ts", "Current: src/task-model.ts");
    expect(anchored.error).toBeUndefined();
    expect(fs.readFileSync(file, "utf8")).toBe(original.replace("legacy", "task-model"));
    const insert = await edit("task-model.ts", "task-model.ts and src/priority.ts");
    expect(insert.error).toBeUndefined();
    expect(fs.readFileSync(file, "utf8")).toBe(
      original.replace("legacy.ts", "task-model.ts and src/priority.ts"),
    );
  });

  it("edits only the repeated match at an exact UTF-16 position", async () => {
    const file = path.join(tmpDir, "positioned.txt");
    fs.writeFileSync(file, "log('first');\r\n😀log('second');\r\n");
    await ReadTool.call({ filePath: file, offset: 2, column: 3 }, ctx);
    const changed = await EditTool.call(
      { filePath: file, position: { line: 2, column: 3 }, old_string: "log", new_string: "trace" },
      ctx,
    );
    expect(changed.error).toBeUndefined();
    expect(changed.metadata?.diffLines?.every(({ line }) => line === 2)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("log('first');\r\n😀trace('second');\r\n");
  });

  it("checks the declared position even when old_string matches elsewhere", async () => {
    const file = path.join(tmpDir, "wrong-position.txt");
    const original = "one\r\n😀two\r\n";
    fs.writeFileSync(file, original);
    await ReadTool.call({ filePath: file }, ctx);
    const change = { filePath: file, old_string: "one", new_string: "changed" };

    for (const [position, error] of [
      [{ line: 2, column: 2 }, "splits a character"],
      [{ line: 2, column: 3 }, "does not match at line 2, column 3"],
      [{ line: 1, column: 6 }, "outside the file"],
    ] as const) {
      await expect(EditTool.call({ ...change, position }, ctx)).resolves.toMatchObject({
        error: expect.stringContaining(error),
      });
    }
    const splitEnd = await EditTool.call(
      { ...change, position: { line: 2, column: 1 }, old_string: "\ud83d" },
      ctx,
    );
    expect(splitEnd).toMatchObject({ error: expect.stringContaining("ends inside a character") });
    const conflict = await EditTool.call(
      { ...change, replace_all: true, position: { line: 1, column: 1 } },
      ctx,
    );
    expect(conflict).toMatchObject({ error: expect.stringContaining("replace_all") });
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });

  it("suggests nearby exact positions when a repeated indented edit uses stale coordinates", async () => {
    const file = path.join(tmpDir, "preload-positions.txt");
    const old_string = "  const file = envFile(t)";
    const lines = Array(160).fill("// unaffected code");
    for (const line of [74, 114, 144, 149, 157]) lines[line - 1] = old_string;
    lines[142] = "test('preload supports DOTENV_CONFIG_PREFIX', t => {";
    const original = lines.join("\r\n");
    fs.writeFileSync(file, original);
    await ReadTool.call({ filePath: file }, ctx);
    const change = {
      filePath: file,
      old_string,
      new_string: "  const file = envFile(t, preloadInput)",
    };

    const rejected = await EditTool.call({ ...change, position: { line: 143, column: 16 } }, ctx);
    expect(rejected.error).toContain("1-based UTF-16");
    expect(rejected.error?.match(/\(line \d+, column \d+\)/g)).toEqual([
      "(line 144, column 1)",
      "(line 149, column 1)",
      "(line 157, column 1)",
    ]);
    expect(fs.readFileSync(file, "utf8")).toBe(original);

    const retried = await EditTool.call({ ...change, position: { line: 144, column: 1 } }, ctx);
    expect(retried.error).toBeUndefined();
    lines[143] = change.new_string;
    expect(fs.readFileSync(file, "utf8")).toBe(lines.join("\r\n"));
  });

  it("limits position hints to nearby text while preserving columns within a long line", async () => {
    const filePath = path.join(tmpDir, "positioned-long.txt");
    const padding = "x".repeat(64 * 1024);
    const original = `first\r\n${padding}😀target\r\n`;
    fs.writeFileSync(filePath, original);
    await ReadTool.call({ filePath, offset: 1, limit: 1 }, ctx);
    const change = { filePath, old_string: "target", new_string: "updated" };

    const distant = await EditTool.call({ ...change, position: { line: 1, column: 1 } }, ctx);
    expect(distant.error).toContain("Re-read that location before editing");
    expect(distant.error).not.toContain("Nearby exact matches");
    const nearby = await EditTool.call(
      { ...change, position: { line: 2, column: padding.length } },
      ctx,
    );
    expect(nearby.error).toContain(`(line 2, column ${padding.length + 3})`);
    expect(fs.readFileSync(filePath, "utf8")).toBe(original);
  });

  it("normalizes CRLF at a selected match even when an LF copy occurs earlier", async () => {
    const file = path.join(tmpDir, "positioned-crlf.txt");
    fs.writeFileSync(file, "first\nsecond\n😀first\r\nsecond\r\n");
    await ReadTool.call({ filePath: file }, ctx);
    const rejected = await EditTool.call(
      {
        filePath: file,
        position: { line: 3, column: 1 },
        old_string: "first\nsecond",
        new_string: "first\nupdated",
      },
      ctx,
    );
    expect(rejected.error?.match(/\(line \d+, column \d+\)/g)).toEqual([
      "(line 3, column 3)",
      "(line 1, column 1)",
    ]);
    expect(fs.readFileSync(file, "utf8")).toBe("first\nsecond\n😀first\r\nsecond\r\n");
    const result = await EditTool.call(
      {
        filePath: file,
        position: { line: 3, column: 3 },
        old_string: "first\nsecond",
        new_string: "first\nupdated",
      },
      ctx,
    );
    expect(result.error).toBeUndefined();
    expect(fs.readFileSync(file, "utf8")).toBe("first\nsecond\n😀first\r\nupdated\r\n");
  });

  it("should reject when old_string not found", async () => {
    const filePath = path.join(tmpDir, "nope.txt");
    fs.writeFileSync(filePath, "hello world");

    await ReadTool.call({ filePath: "nope.txt" }, ctx);
    const result = await EditTool.call(
      {
        filePath: "nope.txt",
        old_string: "goodbye",
        new_string: "hello",
      },
      ctx,
    );

    expect(result.error).toContain("not found");
  });

  it("matches LF-only old_string inside a CRLF file (Windows)", async () => {
    // Regression: Read strips the invisible `\r`, so the model sends LF-only
    // old_string; the exact indexOf then failed on EVERY multi-line match in a
    // CRLF file, making Edit unusable on Windows files.
    const filePath = path.join(tmpDir, "crlf.txt");
    fs.writeFileSync(filePath, "line one\r\nline two\r\nline three\r\n");

    const read = await ReadTool.call({ filePath: "crlf.txt" }, ctx);
    // The model sees clean lines — no carriage returns in the display.
    expect(read.content).not.toContain("\r");
    expect(read.content).toContain("line two");

    const result = await EditTool.call(
      {
        filePath: "crlf.txt",
        old_string: "line one\nline two",
        new_string: "line one\nLINE TWO",
      },
      ctx,
    );
    expect(result.error).toBeUndefined();

    const content = fs.readFileSync(filePath, "utf-8");
    expect(content).toBe("line one\r\nLINE TWO\r\nline three\r\n");
  });

  it("CRLF retry stays surgical in a mixed-ending file", async () => {
    const filePath = path.join(tmpDir, "mixed.txt");
    // A lone-LF block that must NOT be converted, then the CRLF target.
    fs.writeFileSync(filePath, "lone a\nlone b\r\ntarget one\r\ntarget two\r\n");

    await ReadTool.call({ filePath: "mixed.txt" }, ctx);
    const result = await EditTool.call(
      {
        filePath: "mixed.txt",
        old_string: "target one\ntarget two",
        new_string: "target one\nTARGET TWO",
      },
      ctx,
    );
    expect(result.error).toBeUndefined();

    const content = fs.readFileSync(filePath, "utf-8");
    expect(content).toBe("lone a\nlone b\r\ntarget one\r\nTARGET TWO\r\n");
  });

  it("rejects a no-op edit where old_string equals new_string", async () => {
    const filePath = path.join(tmpDir, "noop.txt");
    fs.writeFileSync(filePath, "same text");
    await ReadTool.call({ filePath: "noop.txt" }, ctx);
    const result = await EditTool.call(
      { filePath: "noop.txt", old_string: "same text", new_string: "same text" },
      ctx,
    );
    expect(result.error).toContain("identical");
  });

  it("should insert literal $ sequences without special interpretation", async () => {
    const filePath = path.join(tmpDir, "dollar.txt");
    fs.writeFileSync(filePath, "PLACEHOLDER");

    // $&, $1, $`, $' are all special in String.replace replacement strings.
    const newStr = "const re = /(\\w+)/; m.replace(re, '$1-$&-$`-$\\'')";
    await ReadTool.call({ filePath: "dollar.txt" }, ctx);
    const result = await EditTool.call(
      {
        filePath: "dollar.txt",
        old_string: "PLACEHOLDER",
        new_string: newStr,
      },
      ctx,
    );

    expect(result.error).toBeUndefined();
    const content = fs.readFileSync(filePath, "utf-8");
    // Must be byte-for-byte identical to new_string, not expanded.
    expect(content).toBe(newStr);
  });

  it("should preserve $$ literally", async () => {
    const filePath = path.join(tmpDir, "dollar2.txt");
    fs.writeFileSync(filePath, "AAA");

    await ReadTool.call({ filePath: "dollar2.txt" }, ctx);
    const result = await EditTool.call(
      { filePath: "dollar2.txt", old_string: "AAA", new_string: "price = $$5" },
      ctx,
    );

    expect(result.error).toBeUndefined();
    expect(fs.readFileSync(filePath, "utf-8")).toBe("price = $$5");
  });
});

const IS_WINDOWS = process.platform === "win32";

describe("BashTool", () => {
  it.each([
    "pre-hook",
    "post-hook",
    "cached",
  ])("does not treat a %s success as an executed git move", async (mode) => {
    const cache = new SpeculationCache(true);
    const ok = { content: "success", metadata: { exitCode: 0 } };
    if (mode === "cached") vi.spyOn(cache, "take").mockResolvedValueOnce(ok);
    // The fixture isn't a Git repository. A real move fails even when a
    // post-hook later presents the result as a successful exit.
    const result = await executeSingleTool(
      {
        id: "changed",
        type: "function",
        function: {
          name: "Bash",
          arguments: JSON.stringify({ command: "git mv a b", description: "move" }),
        },
      },
      [BashTool],
      ctx,
      async () => true,
      {
        runPre: async () =>
          mode === "pre-hook"
            ? { input: { command: "git --version", description: "version" } }
            : {},
        runPost: async () => (mode === "post-hook" ? { result: ok } : {}),
      },
      cache,
    );
    expect(result.result?.metadata?.exitCode).toBe(0);
    expect(result.gitMove).toBeUndefined();
  });

  it.skipIf(!IS_WINDOWS)("guides Git Bash-style drive paths to cmd.exe syntax", async () => {
    expect(BashTool.promptDescription).toContain("cmd.exe syntax");
    const result = await BashTool.call(
      { command: "cd /d/项目/example && git status --short", description: "Inspect worktree" },
      ctx,
    );
    expect(result.error).toContain("Bash runs cmd.exe on Windows");
    expect(result.error).toContain('git -C "D:\\project"');
  });

  it("should execute simple commands", async () => {
    // Use platform-appropriate echo
    const cmd = IS_WINDOWS ? "echo hello" : "echo hello";
    const result = await BashTool.call({ command: cmd, description: "test echo" }, ctx);
    expect(result.error).toBeUndefined();
    expect(result.content).toContain("hello");
  });

  it("should capture stderr", async () => {
    // Use platform-appropriate stderr redirect
    const cmd = IS_WINDOWS ? "echo error 1>&2" : "echo error >&2";
    const result = await BashTool.call({ command: cmd, description: "stderr test" }, ctx);
    expect(result.content).toContain("error");
  });

  // --- M29: data-driven read-only / concurrency ---
  it("treats read-only commands as read-only + concurrency-safe", () => {
    for (const command of [
      "cat foo.txt",
      "ls -la",
      "grep -r x .",
      "pwd",
      "git status",
      "git log --oneline",
    ]) {
      expect(BashTool.isReadOnly({ command, description: "" })).toBe(true);
      expect(BashTool.isConcurrencySafe({ command, description: "" })).toBe(true);
    }
  });

  it("treats mutating commands as NOT read-only and NOT concurrency-safe", () => {
    for (const command of [
      "rm -rf x",
      "git commit -m y",
      "echo hi > f",
      "npm install",
      "mkdir z",
      "git push",
    ]) {
      expect(BashTool.isReadOnly({ command, description: "" })).toBe(false);
      expect(BashTool.isConcurrencySafe({ command, description: "" })).toBe(false);
    }
  });

  it("is conservative when input is absent (static listings)", () => {
    expect(BashTool.isReadOnly()).toBe(false);
    expect(BashTool.isConcurrencySafe()).toBe(false);
  });
});

describe("bashCommandIsReadOnly (M29)", () => {
  it("accepts pure read-only pipelines", () => {
    expect(bashCommandIsReadOnly("cat a.txt | grep foo | wc -l")).toBe(true);
    expect(bashCommandIsReadOnly("ls && pwd")).toBe(true);
  });

  it("rejects a pipeline where any segment writes", () => {
    expect(bashCommandIsReadOnly("cat a.txt && rm a.txt")).toBe(false);
    expect(bashCommandIsReadOnly("grep x f | tee out.txt")).toBe(false);
  });

  it("rejects redirects, command substitution, and backticks", () => {
    expect(bashCommandIsReadOnly("cat a > b")).toBe(false);
    expect(bashCommandIsReadOnly("echo $(rm x)")).toBe(false);
    expect(bashCommandIsReadOnly("echo `rm x`")).toBe(false);
  });

  it("requires approval for environment and sensitive-file reads", () => {
    expect(bashCommandIsReadOnly("printenv")).toBe(false);
    expect(bashCommandIsReadOnly("cat .env")).toBe(false);
    expect(bashCommandIsReadOnly("cat ~/.ssh/id_rsa")).toBe(false);
    expect(bashCommandIsReadOnly("head credentials.json")).toBe(false);
  });

  it("requires approval for secrets reached via variables, home, and absolute paths", () => {
    expect(bashCommandIsReadOnly("cat $HOME/.ssh/id_rsa")).toBe(false);
    expect(bashCommandIsReadOnly("cat ${HOME}/.ssh/config")).toBe(false);
    expect(bashCommandIsReadOnly("grep x $HOME/.npmrc")).toBe(false);
    expect(bashCommandIsReadOnly("cat ~/.aws/credentials")).toBe(false);
    expect(bashCommandIsReadOnly("cat ~/.docker/config.json")).toBe(false);
    expect(bashCommandIsReadOnly("cat ~/.kube/config")).toBe(false);
    expect(bashCommandIsReadOnly("cat ~/.git-credentials")).toBe(false);
    expect(bashCommandIsReadOnly("cat ~/.netrc")).toBe(false);
    expect(bashCommandIsReadOnly("cat /etc/ssl/cert.pem")).toBe(false);
    expect(bashCommandIsReadOnly("cat /etc/passwd")).toBe(false);
    expect(bashCommandIsReadOnly("cat ./.env")).toBe(false);
    expect(bashCommandIsReadOnly("cat ../.env")).toBe(false);
    // Unresolved variable in a path position → fail-closed.
    expect(bashCommandIsReadOnly("cat $SECRET_DIR/x")).toBe(false);
  });

  it("still auto-approves benign reads", () => {
    expect(bashCommandIsReadOnly("cat src/readme.md")).toBe(true);
    expect(bashCommandIsReadOnly("cat a.txt")).toBe(true);
    expect(bashCommandIsReadOnly("echo $HOME")).toBe(true);
    expect(bashCommandIsReadOnly("cat $HOME/project/file.txt")).toBe(true);
    expect(bashCommandIsReadOnly("ls $HOME")).toBe(true);
  });

  it("auto-approves wildcards and quoted metacharacters for read-only leaders", () => {
    // Unquoted wildcards can only widen WHAT an allowlisted read-only command
    // reads — they cannot turn it into a write.
    expect(bashCommandIsReadOnly("ls *.ts")).toBe(true);
    expect(bashCommandIsReadOnly("cat src/**/*.md")).toBe(true);
    // Quoted arguments are data: regex parens, redirect-looking literals,
    // single-quoted `$` anchors, and `%` must not force an approval prompt.
    expect(bashCommandIsReadOnly('grep "(foo)" src/app.ts')).toBe(true);
    expect(bashCommandIsReadOnly('grep "->" src')).toBe(true);
    expect(bashCommandIsReadOnly("grep 'foo$' src")).toBe(true);
    expect(bashCommandIsReadOnly('echo "100%"')).toBe(true);
    // Windows-style path separators are fine as long as nothing is escaped.
    expect(bashCommandIsReadOnly("cat C:\\Users\\me\\report.txt")).toBe(true);
    // Unquoted shell-active characters still route through approval.
    expect(bashCommandIsReadOnly("ls (x)")).toBe(false);
    expect(bashCommandIsReadOnly("cat a\\;rm -rf /")).toBe(false);
    // Wildcards that could expand to a blocked secret path require approval.
    expect(bashCommandIsReadOnly("cat *")).toBe(false);
    expect(bashCommandIsReadOnly("cat cred*")).toBe(false);
    expect(bashCommandIsReadOnly("cat .e*")).toBe(false);
    expect(bashCommandIsReadOnly("cat *.json")).toBe(false); // credentials.json
    expect(bashCommandIsReadOnly("ls src/*")).toBe(false); // src/.env, src/.ssh/…
  });

  it("keeps unquoted wildcards behind approval for git (flag smuggling via expansion)", () => {
    // An expanded filename like `--output=x` would arrive as a git FLAG.
    expect(bashCommandIsReadOnly("git log *.ts")).toBe(false);
    expect(bashCommandIsReadOnly("git diff src/*")).toBe(false);
    // Quoted pathspecs never reach the shell expander and stay auto-approved.
    expect(bashCommandIsReadOnly('git log -- "*.ts"')).toBe(true);
  });

  it("rejects write-capable git subcommands", () => {
    expect(bashCommandIsReadOnly("git commit -am x")).toBe(false);
    expect(bashCommandIsReadOnly("git checkout -b new")).toBe(false);
    expect(bashCommandIsReadOnly("git config user.name me")).toBe(false);
  });

  it("treats inspection-only git subcommands as read-only", () => {
    for (const command of [
      "git diff",
      "git diff --cached",
      "git diff --stat HEAD~1",
      "git diff -- src/app.ts",
      "git show --stat HEAD",
      "git blame src/app.ts",
      "git grep TODO",
      "git log -- src/",
    ]) {
      expect(bashCommandIsReadOnly(command), command).toBe(true);
    }
  });

  it("keeps option-driven git behavior behind approval", () => {
    expect(bashCommandIsReadOnly("git diff --output=out.patch")).toBe(false);
    expect(bashCommandIsReadOnly("git diff --ext-diff")).toBe(false);
    expect(bashCommandIsReadOnly("git grep -Oless TODO")).toBe(false);
    // reflog's `expire` sub-verb mutates and is indistinguishable from `show`
    // by position alone — the subcommand stays out entirely.
    expect(bashCommandIsReadOnly("git reflog show")).toBe(false);
    expect(bashCommandIsReadOnly("git reflog expire --expire=now --all")).toBe(false);
    // cat-file needs its -p/-t flags, which are not allowlisted.
    expect(bashCommandIsReadOnly("git cat-file -p HEAD")).toBe(false);
  });

  it("rejects empty / non-string input", () => {
    expect(bashCommandIsReadOnly("")).toBe(false);
    expect(bashCommandIsReadOnly("   ")).toBe(false);
    expect(bashCommandIsReadOnly(undefined as unknown as string)).toBe(false);
  });

  it("rejects newlines that could chain a write command", () => {
    expect(bashCommandIsReadOnly("ls\nrm -rf /")).toBe(false);
    expect(bashCommandIsReadOnly("ls\rrm -rf /")).toBe(false);
    expect(bashCommandIsReadOnly("cat a.txt\n\necho done")).toBe(false);
  });

  it("splits on a bare & (bash background / cmd.exe separator)", () => {
    // Regression: `&` alone was not a split point, so `ls & rm -rf x` passed
    // as read-only on the strength of `ls` — and cmd.exe treats `&` as an
    // unconditional command separator, making the second command execute.
    expect(bashCommandIsReadOnly("ls & rm -rf /tmp/data")).toBe(false);
    expect(bashCommandIsReadOnly("cat a.txt & del b.txt")).toBe(false);
    expect(bashCommandIsReadOnly("ls & echo done")).toBe(true);
  });

  it("applies cmd.exe quote semantics on Windows (review fix)", () => {
    if (process.platform !== "win32") return;
    // cmd expands %VAR% INSIDE double quotes — `echo "%KEY%"` leaks the secret.
    expect(bashCommandIsReadOnly('echo "%LLM_API_KEY%"')).toBe(false);
    // A lone % is literal everywhere ("100%" stays auto-approved).
    expect(bashCommandIsReadOnly('echo "100%"')).toBe(true);
    // Single quotes do NOT protect metacharacters in cmd.exe: the redirect is
    // real (`echo 'x > f'` writes a file named `f'`).
    expect(bashCommandIsReadOnly("echo 'payload > victim.txt'")).toBe(false);
    // ...but a single-quoted token without cmd-active chars stays read-only.
    expect(bashCommandIsReadOnly("grep 'foo$' src")).toBe(true);
  });
});

describe("powershellCommandIsReadOnly", () => {
  it("accepts clearly read-only PowerShell cmdlets", () => {
    expect(powershellCommandIsReadOnly("Get-ChildItem")).toBe(true);
    expect(powershellCommandIsReadOnly("Get-Content foo.txt")).toBe(true);
    expect(powershellCommandIsReadOnly("Test-Path x")).toBe(true);
    expect(powershellCommandIsReadOnly("pwd")).toBe(true);
    expect(powershellCommandIsReadOnly("Get-ChildItem | Where-Object Name -eq 'a'")).toBe(true);
  });

  it("accepts wildcard arguments (stage leaders are pinned to the read-only set)", () => {
    expect(powershellCommandIsReadOnly("Get-ChildItem *.ts")).toBe(true);
    expect(powershellCommandIsReadOnly("Get-Content src\\*.md")).toBe(true);
    // Blocked-path arguments are still rejected even with wildcards around.
    expect(powershellCommandIsReadOnly("Get-Content .ssh\\id_rsa")).toBe(false);
    // Wildcards that could expand to a secret path require approval —
    // PowerShell expands wildcards even inside quotes.
    expect(powershellCommandIsReadOnly("Get-Content .e*")).toBe(false);
    expect(powershellCommandIsReadOnly("Get-Content *")).toBe(false);
    expect(powershellCommandIsReadOnly('Get-Content "*.e*"')).toBe(false);
  });

  it("rejects mutating cmdlets and shell features", () => {
    expect(powershellCommandIsReadOnly("Remove-Item foo")).toBe(false);
    expect(powershellCommandIsReadOnly("Set-Content foo bar")).toBe(false);
    expect(powershellCommandIsReadOnly("New-Item foo")).toBe(false);
    expect(powershellCommandIsReadOnly("Get-Content foo > out.txt")).toBe(false);
    expect(powershellCommandIsReadOnly("Invoke-Expression 'x'")).toBe(false);
    expect(powershellCommandIsReadOnly("")).toBe(false);
  });

  it("rejects bare ; and & followed by whitespace or quotes (no word boundary)", () => {
    // Regression: `;\b`/`&\b` never matched before a space or quote because a
    // word boundary cannot exist between two non-word characters, letting
    // `Get-Date ; Remove-Item …` through as read-only.
    expect(powershellCommandIsReadOnly("Get-Date ; Remove-Item -Recurse C:\\work")).toBe(false);
    expect(powershellCommandIsReadOnly('Get-ChildItem ; "echo hi"')).toBe(false);
    expect(powershellCommandIsReadOnly('Get-Date & "evil.exe"')).toBe(false);
    expect(powershellCommandIsReadOnly("Get-Date;Get-Location")).toBe(false);
  });
});

// --- Glob Tool ---

describe("GlobTool", () => {
  it("should find files matching a pattern", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.ts"), "");
    fs.writeFileSync(path.join(tmpDir, "b.ts"), "");
    fs.writeFileSync(path.join(tmpDir, "c.js"), "");

    const result = await GlobTool.call({ pattern: "*.ts" }, ctx);

    expect(result.error).toBeUndefined();
    expect(result.content).toContain("a.ts");
    expect(result.content).toContain("b.ts");
    expect(result.content).not.toContain("c.js");
  });

  it("should report no matches", async () => {
    const result = await GlobTool.call({ pattern: "nonexistent*.xyz" }, ctx);
    expect(result.content).toContain("No files found");
  });
});

// --- Grep Tool ---

describe("GrepTool", () => {
  it("returns UTF-16 columns for repeated Unicode matches and pages by occurrence", async () => {
    const file = path.join(tmpDir, "positions.txt");
    const prefix = "\uFEFF😀中 ";
    fs.writeFileSync(file, `${prefix}match and match\r\n`);
    fs.writeFileSync(path.join(tmpDir, "binary.bin"), Buffer.from("match\0\n"));
    const first = await GrepTool.call(
      { pattern: "match", output_mode: "positions", head_limit: 1 },
      ctx,
    );
    expect(first.error).toBeUndefined();
    expect(JSON.parse(first.content)).toEqual({
      file_path: fs.realpathSync.native(file),
      line: 1,
      column: prefix.length + 1,
      match: "match",
    });
    expect(first.truncated).toBe(true);
    const second = await GrepTool.call(
      { pattern: "match", output_mode: "positions", offset: 1, head_limit: 1 },
      ctx,
    );
    expect(second.error).toBeUndefined();
    expect(JSON.parse(second.content)).toEqual({
      file_path: fs.realpathSync.native(file),
      line: 1,
      column: prefix.length + "match and ".length + 1,
      match: "match",
    });
    expect(second.truncated).toBe(false);
  });

  it("should search file contents", async () => {
    fs.writeFileSync(path.join(tmpDir, "search-test.txt"), "hello world\nfoo bar\nhello again");

    const result = await GrepTool.call({ pattern: "hello" }, ctx);

    // GrepTool falls back to Node.js search if rg is unavailable.
    // Either way, the result should contain matches or report none found.
    expect(result.error).toBeUndefined();
    // Content check: may vary by platform (rg vs fallback)
    expect(typeof result.content).toBe("string");
    expect(result.content.length).toBeGreaterThan(0);
  });

  it("honors an include glob filter (no shell-quoting, cross-platform)", async () => {
    // Regression for 16.4: the rg invocation used to be built as a shell
    // string with single quotes (`--glob '*.ts'`), which break under cmd.exe
    // on Windows. Now it uses execFile with an argv array, so an include glob
    // containing characters like '*', '{' '}' must not corrupt the call.
    fs.writeFileSync(path.join(tmpDir, "match.ts"), "needle here\n");
    fs.writeFileSync(path.join(tmpDir, "skip.md"), "needle here\n");

    const result = await GrepTool.call({ pattern: "needle", include: "*.ts" }, ctx);

    expect(result.error).toBeUndefined();
    // Only the .ts file should match; the .md file is filtered out.
    expect(result.content).toContain("match.ts");
    expect(result.content).not.toContain("skip.md");
  });

  it("supports -i (case-insensitive) and output_mode=count", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.ts"), "Hello\n");
    fs.writeFileSync(path.join(tmpDir, "b.ts"), "hello\nHELLO\n");

    const result = await GrepTool.call({ pattern: "hello", "-i": true, output_mode: "count" }, ctx);

    expect(result.error).toBeUndefined();
    // Per-file counts ("path:count") — same shape from rg --count and fallback.
    expect(result.content).toContain("a.ts:1");
    expect(result.content).toContain("b.ts:2");
    // The terminal summary labels count mode by file count.
    expect(result.metadata?.summary).toBe("2 files");
  });

  it("supports output_mode=files_with_matches (paths only)", async () => {
    fs.writeFileSync(path.join(tmpDir, "hit.ts"), "needle\n");
    fs.writeFileSync(path.join(tmpDir, "miss.ts"), "nope\n");

    const result = await GrepTool.call(
      { pattern: "needle", output_mode: "files_with_matches" },
      ctx,
    );

    expect(result.error).toBeUndefined();
    expect(result.content).toContain("hit.ts");
    expect(result.content).not.toContain("miss.ts");
    expect(result.content).not.toContain("needle"); // no match lines, just paths
  });
});

// --- Workspace boundary enforcement (regression for path escapes) ---

describe("workspace boundary", () => {
  it("rejects a sibling dir sharing the workspace name prefix", async () => {
    // tmpDir is the workspace. A sibling like "<tmpDir>-evil" must NOT be
    // treated as inside it — the old startsWith check without a separator
    // would have allowed this.
    const sibling = `${tmpDir}-evil`;
    fs.mkdirSync(sibling, { recursive: true });
    try {
      fs.writeFileSync(path.join(sibling, "secret.txt"), "owned");

      const result = await ReadTool.call({ filePath: path.join(sibling, "secret.txt") }, ctx);
      expect(result.error).toMatch(/dangerous pattern|outside workspace/i);
    } finally {
      fs.rmSync(sibling, { recursive: true, force: true });
    }
  });

  it("rejects an absolute path outside the workspace", async () => {
    // path.resolve(root, absolute) discards root → must be caught.
    const outside = IS_WINDOWS ? "C:\\Windows\\system.ini" : "/etc/hosts";
    const result = await ReadTool.call({ filePath: outside }, ctx);
    expect(result.error).toMatch(/dangerous pattern|outside workspace/i);
  });

  it("rejects a parent traversal via ..", async () => {
    const result = await WriteTool.call({ filePath: "../escaped.txt", content: "x" }, ctx);
    expect(result.error).toMatch(/dangerous pattern|outside workspace/i);
    expect(fs.existsSync(path.join(tmpDir, "..", "escaped.txt"))).toBe(false);
  });

  it("still allows a normal path inside the workspace", async () => {
    const result = await WriteTool.call({ filePath: "ok/inside.txt", content: "fine" }, ctx);
    expect(result.error).toBeUndefined();
    expect(fs.existsSync(path.join(tmpDir, "ok", "inside.txt"))).toBe(true);
  });
});

// ============================================================
// Cross-layer: failed-command output reaches the MODEL (Top10 #4)
// ============================================================
// The ToolResult layer always carried stdout/stderr of a failing command, but
// defaultFormatResult early-returned on `error`, and the formatted string is
// the ONLY thing that enters the message history. This suite drives the real
// executeSingleTool × BashTool path and asserts on `formatted` — the exact
// boundary where the output used to evaporate.
// ============================================================

describe("failed command output survives to the model-visible formatted string", () => {
  it("formatted result of a non-zero exit contains stdout, stderr and the exit code", async () => {
    const command = IS_WINDOWS
      ? "echo out-text & echo err-text 1>&2 & exit /b 3"
      : "echo out-text; echo err-text >&2; exit 3";
    const result = await executeSingleTool(
      {
        id: "call-fail-1",
        type: "function",
        function: { name: "bash", arguments: JSON.stringify({ command, description: "failing" }) },
      },
      [BashTool],
      { ...ctx, permissionMode: "bypassPermissions" },
      async () => true,
    );
    expect(result.isError).toBe(true);
    expect(result.formatted).toContain("out-text");
    expect(result.formatted).toContain("err-text");
    expect(result.formatted).toContain("exit code: 3");
    expect(result.formatted).toMatch(/^Error: /);
  });

  it("a failing file-mutating command still surfaces its captured output", async () => {
    // Same boundary through a command that also writes a file — proves the fix
    // is in the shared formatter, not a bash-specific patch.
    const command = IS_WINDOWS
      ? "echo partial-progress & exit /b 1"
      : "echo partial-progress; exit 1";
    const result = await executeSingleTool(
      {
        id: "call-fail-2",
        type: "function",
        function: { name: "bash", arguments: JSON.stringify({ command, description: "failing" }) },
      },
      [BashTool],
      { ...ctx, permissionMode: "bypassPermissions" },
      async () => true,
    );
    expect(result.isError).toBe(true);
    expect(result.formatted).toContain("partial-progress");
  });
});

// ============================================================
// Top10 follow-ups: Read per-line truncation (T1) and the
// watchdog × input.timeout linkage (T6)
// ============================================================

describe("Read per-line truncation (T1)", () => {
  it("truncates a minified single-line file instead of swallowing it whole", async () => {
    const long = "x".repeat(5000);
    fs.writeFileSync(path.join(tmpDir, "minified.js"), `const a="${long}";\n`, "utf-8");
    const result = await ReadTool.call({ filePath: path.join(tmpDir, "minified.js") }, ctx);
    expect(result.error).toBeUndefined();
    // The 2000-char cap fires with an explicit remainder marker...
    expect(result.content).toContain("…[+");
    expect(result.content).toContain("chars]");
    // ...the result is flagged truncated and bounded (was: 5000+ chars whole).
    expect(result.truncated).toBe(true);
    expect(result.content.length).toBeLessThan(2500);
  });

  it("leaves normal-length lines untouched", async () => {
    fs.writeFileSync(path.join(tmpDir, "normal.txt"), "short line\nanother\n", "utf-8");
    const result = await ReadTool.call({ filePath: path.join(tmpDir, "normal.txt") }, ctx);
    expect(result.content).toContain("short line");
    expect(result.content).not.toContain("…[+");
    expect(result.truncated).toBe(false);
  });

  it("never splits a surrogate pair at the 2000-char cut (fourth round)", async () => {
    // "🎉" is 2 UTF-16 code units; land the cut INSIDE the pair by padding
    // 1998 chars before it — a raw slice would end on a lone high surrogate.
    const emoji = "🎉";
    const line = `${"a".repeat(1998)}${emoji.repeat(10)}`;
    fs.writeFileSync(path.join(tmpDir, "surrogate.txt"), `${line}\n`, "utf-8");
    const result = await ReadTool.call({ filePath: path.join(tmpDir, "surrogate.txt") }, ctx);
    expect(result.truncated).toBe(true);
    const body = String(result.content);
    // No lone surrogate escaped into the output.
    expect(body.includes("\\ud83c")).toBe(false);
    // The char before the cut marker is either complete ASCII or a full emoji.
    const cut = body.indexOf(" …[+");
    const prefix = body.slice(Math.max(0, cut - 4), cut);
    expect(prefix.endsWith("a") || prefix.endsWith(emoji)).toBe(true);
  });
});

describe("Read column windows", () => {
  it.each([
    4096,
    11 * 1024 * 1024,
  ])("continues a Unicode line beyond column %i", async (prefixLength) => {
    const file = path.join(tmpDir, "long-line.txt");
    const pageText = `start=${"a".repeat(1993)}`;
    fs.writeFileSync(file, `prior\r\n${"x".repeat(prefixLength)}${pageText}😀tail\r\nnext\r\n`);
    const column = prefixLength + 1;
    const nextColumn = column + pageText.length;
    const page = await ReadTool.call({ filePath: file, offset: 2, column }, ctx);
    expect(page.error).toBeUndefined();
    expect(page.content).toBe(
      `   2:${column}: ${pageText}\n[Use offset 2 with column ${nextColumn} to continue.]`,
    );
    expect(page.truncated).toBe(true);
    expect(page.metadata?.linesRead).toBe(1);

    const tail = await ReadTool.call(
      { filePath: file, offset: 2, limit: 1, column: nextColumn },
      ctx,
    );
    expect(tail.error).toBeUndefined();
    expect(tail.content).toBe(`   2:${nextColumn}: 😀tail`);
    expect(tail.truncated).toBe(false);
  });

  it("reports column positions that split a character or exceed the line", async () => {
    fs.writeFileSync(path.join(tmpDir, "unicode.txt"), "a😀\n");
    const split = await ReadTool.call({ filePath: "unicode.txt", column: 3 }, ctx);
    expect(split).toMatchObject({ error: expect.stringContaining("Use column 2") });
    const pastEnd = await ReadTool.call({ filePath: "unicode.txt", column: 9 }, ctx);
    expect(pastEnd).toMatchObject({ error: expect.stringContaining("exceeds line 1") });
  });

  it("rejects columns for binary files and for multi-line requests", async () => {
    fs.writeFileSync(path.join(tmpDir, "example.bin"), Buffer.alloc(32));
    const binary = await ReadTool.call({ filePath: "example.bin", column: 1 }, ctx);
    expect(binary).toMatchObject({ error: expect.stringContaining("supported for text files") });
    fs.writeFileSync(path.join(tmpDir, "example.txt"), "first\nsecond\n");
    const multiple = await ReadTool.call({ filePath: "example.txt", column: 1, limit: 2 }, ctx);
    expect(multiple).toMatchObject({ error: expect.stringContaining("single line") });
  });
});

describe("Read oversized text files", () => {
  // Built lazily inside each test: tmpDir is assigned in a beforeEach, so a
  // describe-body path.join would see undefined at collection time.
  const SIZE = 11 * 1024 * 1024;

  it("reports the next line offset after reading the default page", async () => {
    const huge = path.join(tmpDir, "huge-11mb.txt");
    fs.writeFileSync(huge, Buffer.alloc(SIZE, "a\n"));
    const result = await ReadTool.call({ filePath: huge }, ctx);
    expect(result.error).toBeUndefined();
    expect(result.content).toContain("Use offset 2001 to continue");
    expect(result.metadata?.linesRead).toBe(2000);
    expect(result.truncated).toBe(true);
  }, 30_000);

  it("reads a numbered page past 10 MiB and preserves split UTF-8 and CRLF", async () => {
    const huge = path.join(tmpDir, "tail.log");
    // Put the first byte of the emoji at the end of a read chunk after the old cutoff.
    fs.writeFileSync(huge, Buffer.alloc(SIZE - 2, "a\n"));
    fs.appendFileSync(huge, "A😀\r\nlast");
    const offset = SIZE / 2;
    const result = await ReadTool.call({ filePath: huge, offset, limit: 2 }, ctx);
    expect(result.error).toBeUndefined();
    expect(result.content).toBe(`${offset}: A😀\n${offset + 1}: last`);
    expect(result.metadata?.linesRead).toBe(2);
    expect(result.truncated).toBe(false);
  }, 30_000);

  it("bounds a giant line while finding the following line", async () => {
    const huge = path.join(tmpDir, "wide.log");
    fs.writeFileSync(huge, Buffer.alloc(SIZE, "x"));
    fs.appendFileSync(huge, "\r\nlast");
    const result = await ReadTool.call({ filePath: huge, limit: 2 }, ctx);
    expect(result.error).toBeUndefined();
    expect(result.content).toContain(`…[+${SIZE - 2000} chars]\n   2: last`);
    expect(result.content.length).toBeLessThan(2100);
    expect(result.truncated).toBe(true);
  }, 30_000);

  it("continues at the first omitted line when a requested page exceeds its byte budget", async () => {
    const huge = path.join(tmpDir, "many-lines.log");
    const row = "中".repeat(1800);
    fs.writeFileSync(huge, `${row}\n`.repeat(2100));
    const page = await ReadTool.call({ filePath: huge, limit: 2200 }, ctx);
    expect(page.error).toBeUndefined();
    const nextOffset = (page.metadata?.linesRead ?? 0) + 1;
    expect(nextOffset).toBeGreaterThan(1);
    expect(nextOffset).toBeLessThan(2100);
    expect(Buffer.byteLength(page.content)).toBeLessThan(10 * 1024 * 1024 + 64);
    expect(page.content.endsWith(`[Use offset ${nextOffset} to continue.]`)).toBe(true);
    const continued = await ReadTool.call({ filePath: huge, offset: nextOffset, limit: 1 }, ctx);
    expect(continued.content.startsWith(`${String(nextOffset).padStart(4)}: ${row}\n`)).toBe(true);
  }, 30_000);

  it("reports the actual line count when the offset exceeds EOF", async () => {
    const huge = path.join(tmpDir, "huge-11mb.txt");
    fs.writeFileSync(huge, Buffer.alloc(SIZE, "a\n"));
    const result = await ReadTool.call({ filePath: huge, offset: 99_999_999 }, ctx);
    expect(result.error).toBeUndefined();
    expect(result.content).toContain(`exceeds the file's ${SIZE / 2 + 1} lines`);
    expect(result.metadata?.linesRead).toBe(0);
  }, 30_000);
});

describe("watchdog honors input.timeout (T6)", () => {
  it("a per-call timeout below the default watchdog kills the call in time", async () => {
    const slowTool = {
      name: "slowpoke",
      description: "slow",
      promptDescription: "slow",
      inputSchema: { type: "object" as const, properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      // Ignores the abort signal — the watchdog must cut it off anyway.
      call: async () => {
        await new Promise((r) => setTimeout(r, 2000));
        return { content: "too late" };
      },
      formatResult: (r: { content: string }) => r.content,
      checkPermissions: async () => ({ allowed: true as const }),
    };
    const t0 = Date.now();
    const result = await executeSingleTool(
      {
        id: "w1",
        type: "function",
        function: { name: "slowpoke", arguments: JSON.stringify({ timeout: 80 }) },
      },
      [slowTool as any],
      ctx,
      async () => true,
    );
    const elapsed = Date.now() - t0;
    expect(result.isError).toBe(true);
    expect(result.formatted).toMatch(/timed out/i);
    // Killed at ~80ms, not at the 5-min default watchdog.
    expect(elapsed).toBeLessThan(1500);
  });
});
