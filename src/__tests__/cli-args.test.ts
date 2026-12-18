import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCliArgs } from "../cli-args.js";

describe("CLI compatibility flags", () => {
  it("parses print, formats, sessions, and directories", () => {
    const a = parseCliArgs([
      "node",
      "ccr",
      "--print",
      "hello",
      "--output-format",
      "json",
      "--input-format=stream-json",
      "--resume",
      "abc",
      "--add-dir",
      "x",
    ]);
    expect(a.print).toBe(true);
    expect(a.prompt).toBe("hello");
    expect(a.outputFormat).toBe("json");
    expect(a.inputFormat).toBe("stream-json");
    expect(a.resume).toBe("abc");
    expect(a.addDirs).toEqual(["x"]);
  });

  it("accepts repeated add-dir and explicit session compatibility flags", () => {
    const a = parseCliArgs([
      "node",
      "ccr",
      "-p",
      "--add-dir",
      "a",
      "--add-dir=b",
      "--session-id",
      "s1",
      "--fork-session",
    ]);
    expect(a.print).toBe(true);
    expect(a.addDirs).toEqual(["a", "b"]);
    expect(a.sessionId).toBe("s1");
    expect(a.forkSession).toBe(true);
  });
});

describe("format and turn validation", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it.each([
    ["--output-format", "jsno"],
    ["--input-format", "jsonl"],
    ["--input-format", "json"],
    ["--output-format", ""],
    ["--max-turns", "1e309"],
    ["--max-turns", "1.5"],
  ])("rejects %s=%s", (flag, value) => {
    expect(() => parseCliArgs(["-p", "hi", `${flag}=${value}`])).toThrow(flag);
  });
  it("prefers the CLI ceiling and rejects a malformed environment limit", () => {
    vi.stubEnv("CCR_MAX_TURNS", "1");
    expect(parseCliArgs([]).maxTurns).toBe(1);
    expect(parseCliArgs(["--max-turns", "2"]).maxTurns).toBe(2);
    expect(parseCliArgs(["--max-turns=unlimited"]).maxTurns).toBe(Infinity);
    vi.stubEnv("CCR_MAX_TURNS", "not-a-number");
    expect(() => parseCliArgs([])).toThrow("CCR_MAX_TURNS");
    expect(parseCliArgs(["--max-turns=2"]).maxTurns).toBe(2);
    expect(() => parseCliArgs(["--max-turns=2", "--max-turns=3"])).toThrow("only");
  });
});
