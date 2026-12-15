// ============================================================
// Tests: EOF-safe CLI input reader
// ============================================================

import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createCliInputReader } from "../cli-input.js";

class FakeReadline extends EventEmitter {
  closed = false;

  line(value: string): void {
    this.emit("line", value);
  }

  close(): void {
    this.closed = true;
    this.emit("close");
  }
}

describe("createCliInputReader", () => {
  it("returns null on EOF instead of throwing ERR_USE_AFTER_CLOSE", async () => {
    const rl = new FakeReadline();
    const reader = createCliInputReader(rl as any);

    rl.close();

    await expect(reader.askQuestion("> ")).resolves.toBeNull();
    expect(reader.isClosed()).toBe(true);
  });

  it("readInput returns null when stdin is already closed", async () => {
    const rl = new FakeReadline();
    const reader = createCliInputReader(rl as any);
    rl.close();

    await expect(reader.readInput()).resolves.toBeNull();
  });

  it("reads a normal single line", async () => {
    const rl = new FakeReadline();
    const reader = createCliInputReader(rl as any);
    rl.line("hello");

    await expect(reader.readInput()).resolves.toBe("hello");
  });

  it("removes a cancelled permission waiter before routing the next line", async () => {
    const rl = new FakeReadline();
    const reader = createCliInputReader(rl as any);
    const scope = new AbortController();
    const permission = reader.askQuestion("", scope.signal);
    scope.abort();
    const next = reader.readInput();
    rl.line("next prompt");
    rl.close();
    await expect(permission).resolves.toBeNull();
    await expect(next).resolves.toBe("next prompt");
  });

  it("keeps scheduled inputs out of permission and continuation prompts", async () => {
    const rl = new FakeReadline();
    const reader = createCliInputReader(rl as any);
    const scheduled = {
      registry: "cron" as const,
      source: "cron" as const,
      jobId: "scheduled-job",
      prompt: "scheduled turn",
      label: "scheduled turn",
    };
    const question = reader.askQuestion("");
    reader.inject(scheduled);
    rl.line("human answer");
    await expect(question).resolves.toBe("human answer");
    await expect(reader.readInput()).resolves.toBe(scheduled);

    rl.line("first\\");
    const multiline = reader.readInput();
    await Promise.resolve();
    reader.inject(scheduled);
    rl.line("second");
    await expect(multiline).resolves.toBe("first\nsecond");
    await expect(reader.readInput()).resolves.toBe(scheduled);
  });

  it("reads backslash-continuation multiline input", async () => {
    const rl = new FakeReadline();
    const reader = createCliInputReader(rl as any);
    rl.line("one\\");
    rl.line("two");

    await expect(reader.readInput()).resolves.toBe("one\ntwo");
  });

  it("reads fenced multiline input", async () => {
    const rl = new FakeReadline();
    const reader = createCliInputReader(rl as any);
    rl.line("```js");
    rl.line("const x = 1;");
    rl.line("```");

    await expect(reader.readInput()).resolves.toBe("```js\nconst x = 1;\n```");
  });

  it("uses partial multiline input if EOF occurs mid-block", async () => {
    const rl = new FakeReadline();
    const reader = createCliInputReader(rl as any);
    rl.line("```js");
    rl.line("const x = 1;");
    rl.close();

    await expect(reader.readInput()).resolves.toBe("```js\nconst x = 1;");
    expect(reader.isClosed()).toBe(true);
  });

  it("drains multiple queued pipe lines across separate readInput calls", async () => {
    const rl = new FakeReadline();
    const reader = createCliInputReader(rl as any);
    rl.line("/cost");
    rl.line("/cost tokens on");
    rl.line("exit");
    rl.close();

    await expect(reader.readInput()).resolves.toBe("/cost");
    await expect(reader.readInput()).resolves.toBe("/cost tokens on");
    await expect(reader.readInput()).resolves.toBe("exit");
    await expect(reader.readInput()).resolves.toBeNull();
  });
});
