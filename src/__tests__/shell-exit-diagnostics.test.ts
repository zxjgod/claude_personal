import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeSingleTool } from "../tool-executor.js";
import { BashTool } from "../tools/core/bash.js";
import { PowerShellTool } from "../tools/core/powershell.js";
import type { ToolContext } from "../types.js";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let root: string;
let context: ToolContext;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccr-shell-diagnostic-"));
  context = { workspaceRoot: root, sessionId: randomUUID(), permissionMode: "default" };
});
afterEach(async () => {
  await vi.waitFor(() => rmSync(root, { recursive: true, force: true }), { timeout: 1500 });
});

const hasPowerShell =
  process.platform === "win32" ||
  spawnSync(process.env.PWSH || "pwsh", ["--version"], { stdio: "ignore" }).status === 0;

it("keeps an actual timeout subject to hooks and distinguishes it from a parent interrupt", async () => {
  const tool = hasPowerShell ? PowerShellTool : BashTool;
  const hidden = randomUUID();
  writeFileSync(
    join(root, "slow.cjs"),
    [
      `console.log(${JSON.stringify(hidden)});`,
      "require('node:fs').writeFileSync('ready', 'yes');",
      "setTimeout(() => {}, 8000);",
    ].join("\n"),
  );
  const call = {
    id: "slow-shell",
    type: "function" as const,
    function: {
      name: tool.name,
      arguments: JSON.stringify({
        command: "node slow.cjs",
        description: "Run until stopped",
        timeout: 2000,
      }),
    },
  };
  const output = await executeSingleTool(call, [tool], context, async () => true, {
    runPre: async () => ({}),
    runPost: async ({ result }) => ({
      result: { ...result, content: result.content.replace(hidden, "filtered progress") },
    }),
  });
  expect(output.isError).toBe(true);
  expect(output.result?.metadata?.timedOut).toBe(true);
  expect(output.formatted).toContain("filtered progress");
  expect(output.formatted).not.toContain(hidden);
  rmSync(join(root, "ready"));
  const controller = new AbortController();
  const pending = executeSingleTool(
    call,
    [tool],
    { ...context, abortSignal: controller.signal },
    async () => true,
    undefined,
    undefined,
    undefined,
    controller.signal,
  );
  try {
    await vi.waitFor(() => expect(existsSync(join(root, "ready"))).toBe(true), { timeout: 4000 });
  } finally {
    controller.abort();
  }
  const interrupted = await pending;
  expect(interrupted).toMatchObject({ outcomeUnknown: true, isError: true });
  expect(interrupted.formatted).not.toContain(hidden);
}, 15000);

it("honors a shorter operator watchdog before the shell's own timeout", async () => {
  vi.stubEnv("CLAUDE_CODE_TOOL_TIMEOUT_MS", "100");
  try {
    writeFileSync(join(root, "slow.cjs"), "setTimeout(()=>{},1000);");
    const result = await executeSingleTool(
      {
        id: "operator-watchdog",
        type: "function",
        function: {
          name: "Bash",
          arguments: JSON.stringify({
            command: "node slow.cjs",
            description: "Run with a short watchdog",
            timeout: 10000,
          }),
        },
      },
      [BashTool],
      context,
      async () => true,
    );
    expect(result).toMatchObject({ outcomeUnknown: true, isError: true });
    expect(result.formatted).toContain("Tool call timed out");
  } finally {
    vi.unstubAllEnvs();
  }
});

it.skipIf(!hasPowerShell)(
  "dispatches the public PowerShell spelling to the registered tool",
  async () => {
    const result = await executeSingleTool(
      {
        id: "shell-alias",
        type: "function",
        function: {
          name: "PowerShell",
          arguments: JSON.stringify({
            command: "Write-Output shell-alias-ok",
            description: "Check name resolution",
          }),
        },
      },
      [PowerShellTool],
      context,
      async () => true,
    );
    expect(result.formatted).toContain("shell-alias-ok");
    expect(result.isError).toBeFalsy();
  },
);

describe.each([BashTool, PowerShellTool])("$name foreground exit diagnostics", (tool) => {
  const nodeCommand =
    tool === PowerShellTool ? "node check.cjs; exit $LASTEXITCODE" : "node check.cjs";
  const realShell = tool === BashTool || hasPowerShell;
  const input = { command: nodeCommand, description: "Run the fixture's check" };

  it.skipIf(!realShell)("reports the assertion that failed and its exit code", async () => {
    writeFileSync(
      join(root, "check.cjs"),
      "console.log('running fixture'); require('node:assert/strict').equal(3, 4, 'total mismatch');",
    );
    const result = await tool.call(input, context);
    expect(result.content).toContain("running fixture");
    expect(result.content).toContain("total mismatch");
    expect(result.metadata?.exitCode).toBe(1);
    expect(result.error).toBe("Command failed (exit code: 1)");
  });

  it("reports the real shell launch error when the working directory does not exist", async () => {
    const result = await tool.call(input, { ...context, workspaceRoot: join(root, "missing") });
    expect(result.content).toMatch(/ENOENT/);
    expect(result.error).toMatch(/could not start shell.*ENOENT/i);
    expect(result.metadata?.exitCode).toBeNull();
  });

  it.skipIf(!realShell).each([127, 143])(
    "keeps an application's chosen exit code %i",
    async (code) => {
      writeFileSync(
        join(root, "check.cjs"),
        `console.error('spawn failed: example ENOENT'); process.exitCode = ${code};`,
      );
      const result = await tool.call(input, context);
      expect(result.content).toContain("spawn failed: example ENOENT");
      expect(result.metadata?.exitCode).toBe(code);
      expect(result.error).toBe(`Command failed (exit code: ${code})`);
    },
  );

  it.skipIf(!realShell)(
    "keeps output produced before an interrupt",
    async () => {
      writeFileSync(
        join(root, "check.cjs"),
        [
          "console.log('partial stdout');",
          "console.error('partial stderr');",
          "require('node:fs').writeFileSync('ready', String(process.pid));",
          "setTimeout(() => {}, 10000);",
        ].join("\n"),
      );
      const controller = new AbortController();
      const pending = tool.call(input, { ...context, abortSignal: controller.signal });
      try {
        await vi.waitFor(() => expect(existsSync(join(root, "ready"))).toBe(true), {
          timeout: 8000,
        });
      } finally {
        controller.abort();
      }
      const result = await pending;
      expect(result.metadata?.aborted).toBe(true);
      expect(result.content).toContain("partial stdout");
      expect(result.content).toContain("partial stderr");
      if (process.platform === "win32") {
        const pid = Number(readFileSync(join(root, "ready"), "utf8"));
        await vi.waitFor(() => expect(alive(pid)).toBe(false));
      }
    },
    15000,
  );

  it.skipIf(!realShell)(
    "classifies a timeout independently of the shell's final status",
    async () => {
      writeFileSync(join(root, "check.cjs"), "setTimeout(() => {}, 700);");
      const result = await tool.call({ ...input, timeout: 200 }, context);
      expect(result.metadata?.timedOut).toBe(true);
      expect(result.error).toMatch(/timed out/i);
      expect(result.error).not.toMatch(/syntax|signal|could not start/i);
    },
  );
});

describe.skipIf(process.platform !== "win32")("Windows foreground process ownership", () => {
  it("keeps an intentionally detached command alive after a successful foreground exit", async () => {
    writeFileSync(
      join(root, "launch.cjs"),
      "require('node:child_process').spawn(process.execPath, ['detached.cjs'], {detached:true, windowsHide:true, stdio:'ignore'}).unref();",
    );
    writeFileSync(
      join(root, "detached.cjs"),
      [
        "const fs = require('node:fs');",
        "const poll = setInterval(() => { if(fs.existsSync('returned')) { fs.writeFileSync('survived', 'yes'); clearInterval(poll); } }, 30);",
        "setTimeout(() => clearInterval(poll), 5000).unref();",
      ].join("\n"),
    );
    const result = await BashTool.call(
      { command: "node launch.cjs", description: "Launch a detached fixture" },
      context,
    );
    expect(result.metadata?.exitCode).toBe(0);
    writeFileSync(join(root, "returned"), "yes");
    await vi.waitFor(() => expect(existsSync(join(root, "survived"))).toBe(true), {
      timeout: 2500,
    });
  });
  it("returns the captured output and reports incomplete cleanup when only a descendant holds stdout", async () => {
    writeFileSync(
      join(root, "launcher.cjs"),
      [
        "require('node:fs').writeFileSync('shell.pid', String(process.ppid));",
        "require('node:child_process').spawn(process.execPath, ['leaf.cjs'], {detached:true, windowsHide:true, stdio:'inherit'}).unref();",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "leaf.cjs"),
      [
        "process.stdout.write('owned leaf output');",
        "require('node:fs').writeFileSync('leaf.pid', String(process.pid));",
        "setTimeout(() => {}, 15000);",
      ].join("\n"),
    );
    const controller = new AbortController();
    const pending = BashTool.call(
      { command: "node launcher.cjs", description: "Observe inherited output" },
      { ...context, abortSignal: controller.signal },
    );
    const readPid = (name: string) => Number(readFileSync(join(root, name), "utf8"));
    let leaf: number | undefined;
    try {
      await vi.waitFor(
        () => {
          leaf = readPid("leaf.pid");
          expect(alive(readPid("shell.pid"))).toBe(false);
        },
        { timeout: 6000 },
      );
      controller.abort();
      const result = await pending;
      expect(result.metadata).toMatchObject({ aborted: true, exitCode: 0 });
      expect(result.content).toContain("owned leaf output");
      expect(result.content).toContain("descendant cleanup could not be confirmed");
      expect(alive(readPid("leaf.pid"))).toBe(true);
    } finally {
      controller.abort();
      if (leaf && alive(leaf)) process.kill(leaf, "SIGKILL");
      await pending;
    }
  }, 12000);
});

it.skipIf(process.platform === "win32")(
  "distinguishes a shell's real SIGTERM from exit 143",
  async () => {
    const result = await BashTool.call(
      { command: "kill -TERM $$", description: "Signal this shell" },
      context,
    );
    expect(result.error).toMatch(/signal SIGTERM/);
    expect(result.metadata?.exitCode).toBeNull();
  },
);
