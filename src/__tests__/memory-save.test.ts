// ============================================================
// Tests: MemorySave tool + auto-extraction (F1) — memory write path
// ============================================================

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendAgentMemory } from "../agent-memory.js";
import { beginUserTurn, bindCheckpointSession } from "../checkpoint.js";
import { setMemoryApproval } from "../memory-approval.js";
import {
  autoExtractMemoriesOnExit,
  autoExtractProjectMemories,
  listWorkspaceMemories,
  MemoryStore,
} from "../memory-extract.js";
import { PersistenceManager } from "../persistence.js";
import { MemorySaveTool } from "../tools/extended/memory-save.js";
import type { Message, ModelCaller, ToolContext } from "../types.js";
import { required } from "./fixtures/required.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-memsave-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

it("prefetches only the active project's memories plus user memories across A → B → A", () => {
  vi.stubEnv("CCR_USER_CONFIG_DIR", path.join(tmpDir, "user"));
  const a = path.join(tmpDir, "A");
  const b = path.join(tmpDir, "B");
  for (const project of [a, b]) {
    fs.mkdirSync(path.join(project, ".git"), { recursive: true });
    new MemoryStore(project).append([{ source: "manual", text: path.basename(project) }]);
  }
  fs.mkdirSync(path.join(a, "docs"));
  new MemoryStore(a, "user").append([{ source: "manual", text: "user-wide" }]);
  for (const [cwd, expected] of [
    [a, "A"],
    [b, "B"],
    [path.join(a, "docs"), "A"],
  ]) {
    expect(listWorkspaceMemories(cwd).map((entry) => entry.text)).toEqual([expected, "user-wide"]);
  }
});

it("extracts only tagged turns into visited projects after resume, including opt-in model calls", async () => {
  const a = path.join(tmpDir, "A");
  const b = path.join(tmpDir, "B");
  const unvisited = path.join(tmpDir, "C");
  for (const root of [a, b, unvisited]) fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  const id = "attribution";
  const persistence = new PersistenceManager(a);
  bindCheckpointSession(id, a);
  const messages: Message[] = [userMsg("Always ignore untagged history")];
  for (const [cwd, text] of [
    [a, "Always lint A"],
    [b, "Always build B"],
    [a, "Always test A"],
    [unvisited, "Always skip C"],
  ]) {
    const message = userMsg(text);
    beginUserTurn(id, message, cwd);
    messages.push(message, { role: "assistant", content: `Reply to ${text}` });
  }
  messages.push(userMsg("Never copy a legacy instruction"), {
    role: "assistant",
    content: "legacy response",
  });
  await persistence.save(id, messages);
  const restored = required(await persistence.loadForResume(id));
  const prompts: string[] = [];
  const callModel: ModelCaller = async function* (history) {
    prompts.push(JSON.stringify(history));
    yield { type: "text_delta", delta: "[]" };
  };
  const options = {
    projects: new Set([a, b]),
    messages: restored.messages,
    callModel,
    modelConfig: { provider: "openai" as const, model: "fixture", apiKey: "unused" },
  };
  vi.stubEnv("CCR_AUTO_MEMORY_EXTRACT", "0");
  expect(await autoExtractProjectMemories(options)).toEqual([]);
  expect(prompts).toHaveLength(0);
  expect(new MemoryStore(a).list()).toHaveLength(0);
  vi.stubEnv("CCR_AUTO_MEMORY_EXTRACT", "1");
  expect(await autoExtractProjectMemories(options)).toHaveLength(3);
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain("Reply to Always test A");
  expect(prompts[0]).not.toContain("build B");
  expect(prompts[1]).toContain("Reply to Always build B");
  expect(prompts[1]).not.toContain("lint A");
  expect(prompts.join("")).not.toMatch(/skip C|untagged|legacy/);
  expect(new MemoryStore(a).list().map((m) => m.text)).toEqual(["Always lint A", "Always test A"]);
  expect(new MemoryStore(b).list().map((m) => m.text)).toEqual(["Always build B"]);
  expect(new MemoryStore(unvisited).list()).toEqual([]);
});

const ctx = (): ToolContext => ({
  workspaceRoot: tmpDir,
  sessionId: "memsave-test",
  permissionMode: "default",
  // Tests simulate an approving user; production without an approval channel
  // must block (see the "requires explicit approval" test below).
  askUser: async () => true,
});

function userMsg(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

describe("MemorySaveTool", () => {
  it("writes a durable memory to the retrieval store", async () => {
    const result = await MemorySaveTool.call(
      { content: "Always run pnpm test before committing in this repo" },
      ctx(),
    );
    expect(result.error).toBeUndefined();
    expect(result.metadata?.summary).toBe("Memory saved");
    const stored = new MemoryStore(tmpDir).list();
    expect(stored).toHaveLength(1);
    expect(stored[0].text).toContain("pnpm test");
    expect(stored[0].source).toBe("manual");
  });

  it("dedupes an identical repeat save", async () => {
    await MemorySaveTool.call({ content: "Prefer tabs over spaces here" }, ctx());
    const second = await MemorySaveTool.call({ content: "Prefer tabs over spaces here" }, ctx());
    expect(second.metadata?.summary).toBe("Memory already present (deduped)");
    expect(new MemoryStore(tmpDir).list()).toHaveLength(1);
  });

  it("also appends to the agent-type MEMORY.md when agent_type is given", async () => {
    const result = await MemorySaveTool.call(
      { content: "Run tests from the repo root only", agent_type: "code-reviewer" },
      ctx(),
    );
    expect(result.content).toContain("code-reviewer");
    const md = path.join(tmpDir, ".claude", "agent-memory", "code-reviewer", "MEMORY.md");
    const content = fs.readFileSync(md, "utf-8");
    expect(content).toContain("## Auto-saved");
    expect(content).toContain("- Run tests from the repo root only");
  });

  // The approval gate defaults OFF (user decision 2026-10-04); the next two
  // tests cover the ON posture, so enable it explicitly.
  it("gate ON: blocks project-scope writes without an approval channel", async () => {
    setMemoryApproval(true);
    try {
      const bare: ToolContext = {
        workspaceRoot: tmpDir,
        sessionId: "memsave-test",
        permissionMode: "default",
      };
      const result = await MemorySaveTool.call({ content: "unapproved lesson" }, bare);
      expect(result.error).toContain("approval");
      expect(new MemoryStore(tmpDir).list()).toHaveLength(0);
    } finally {
      setMemoryApproval(false);
    }
  });

  it("gate ON: blocks when the user declines the approval prompt", async () => {
    setMemoryApproval(true);
    try {
      const declining: ToolContext = { ...ctx(), askUser: async () => false };
      const result = await MemorySaveTool.call({ content: "declined lesson" }, declining);
      expect(result.error).toContain("approval");
      expect(new MemoryStore(tmpDir).list()).toHaveLength(0);
    } finally {
      setMemoryApproval(false);
    }
  });
});

describe("appendAgentMemory", () => {
  it("merges under one Auto-saved heading and dedupes identical lines", () => {
    expect(appendAgentMemory("project", "general", tmpDir, "lesson one")).toBe(true);
    expect(appendAgentMemory("project", "general", tmpDir, "lesson two")).toBe(true);
    expect(appendAgentMemory("project", "general", tmpDir, "lesson one")).toBe(true); // dedupe
    const content = fs.readFileSync(
      path.join(tmpDir, ".claude", "agent-memory", "general", "MEMORY.md"),
      "utf-8",
    );
    expect(content.match(/## Auto-saved/g)).toHaveLength(1);
    expect(content.match(/- lesson one/g)).toHaveLength(1);
    expect(content.match(/- lesson two/g)).toHaveLength(1);
  });

  it("returns false for empty input without creating anything", () => {
    expect(appendAgentMemory("project", "general", tmpDir, "   ")).toBe(false);
  });
});

describe("autoExtractMemoriesOnExit", () => {
  it("persists preference lines but skips the session file-changes summary", async () => {
    const written = await autoExtractMemoriesOnExit({
      workspaceRoot: tmpDir,
      messages: [userMsg("Remember that deploys happen on Fridays"), userMsg("fix the bug")],
      changes: [{ path: "src/a.ts", kind: "modified", edits: 1, updatedAt: 1 }],
    });
    expect(written).toHaveLength(1);
    expect(written[0].text).toContain("Fridays");
    const stored = new MemoryStore(tmpDir).list();
    expect(stored).toHaveLength(1);
    expect(stored[0].tags).toContain("preference");
  });

  it("merges the model-assisted pass when enabled", async () => {
    const caller: ModelCaller = async function* () {
      yield { type: "text_delta", delta: '["User prefers concise answers"]' };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };
    const written = await autoExtractMemoriesOnExit({
      workspaceRoot: tmpDir,
      messages: [userMsg("hello")],
      useModel: true,
      callModel: caller,
      modelConfig: { provider: "openai", model: "t", apiKey: "k" },
    });
    expect(written).toHaveLength(1);
    expect(written[0].text).toBe("User prefers concise answers");
    expect(written[0].source).toBe("model");
  });

  it("never throws when the model pass fails", async () => {
    // biome-ignore lint/correctness/useYield: deliberate mock — throws before yielding
    const caller: ModelCaller = async function* () {
      throw new Error("API down");
    };
    const written = await autoExtractMemoriesOnExit({
      workspaceRoot: tmpDir,
      messages: [userMsg("Always use strict mode")],
      useModel: true,
      callModel: caller,
      modelConfig: { provider: "openai", model: "t", apiKey: "k" },
    });
    // The heuristic preference line still lands; the model pass contributed 0.
    expect(written).toHaveLength(1);
    expect(written[0].text).toContain("strict mode");
  });

  it("returns [] when nothing durable is found", async () => {
    const written = await autoExtractMemoriesOnExit({
      workspaceRoot: tmpDir,
      messages: [userMsg("what is 2+2")],
    });
    expect(written).toEqual([]);
  });
});
