// ============================================================
// Tests: Background Prefetch (M36, kernel §9)
// ============================================================

import { describe, expect, it, vi } from "vitest";
import type { ExtractedMemory } from "../memory-extract.js";
import {
  keywords,
  rankMemories,
  rankSkills,
  renderPrefetchAttachment,
  startPrefetch,
} from "../prefetch.js";
import type { SkillInfo } from "../skills.js";

function mem(text: string): ExtractedMemory {
  return { id: text, ts: "2026-06-30T00:00:00Z", source: "manual", text };
}

function wordSegmenter(split: (text: string) => string[]) {
  return class {
    segment(input: string) {
      let index = 0;
      return split(input).map((segment) => {
        const word = { segment, index, input, isWordLike: true };
        index += segment.length;
        return word;
      });
    }
  };
}

async function withSegmenter(
  segmenter: unknown,
  check: (prefetch: typeof import("../prefetch.js")) => void,
) {
  const shim = Intl as unknown as { Segmenter?: unknown };
  const original = shim.Segmenter;
  shim.Segmenter = segmenter;
  try {
    vi.resetModules();
    check(await import("../prefetch.js"));
  } finally {
    shim.Segmenter = original;
    vi.resetModules();
  }
}

const skills: SkillInfo[] = [
  { name: "security-review", description: "Security review of pending changes" },
  { name: "deep-research", description: "Fan out web searches and synthesize a report" },
  { name: "verify", description: "Run the app and observe behavior" },
];

describe("keywords", () => {
  it("lowercases, drops stopwords and short tokens", () => {
    const k = keywords("Please review the Security of my Authentication");
    expect(k.has("security")).toBe(true);
    expect(k.has("authentication")).toBe(true);
    expect(k.has("review")).toBe(true);
    expect(k.has("the")).toBe(false); // stopword
    expect(k.has("my")).toBe(false); // stopword
  });
});

describe("rankMemories", () => {
  const memories = [
    mem("Always use Vitest for tests in this project"),
    mem("The user prefers tabs over spaces"),
    mem("Deploy runs on the security pipeline"),
  ];

  it("ranks by keyword overlap and drops zero-score", () => {
    const ranked = rankMemories("how do I run the security pipeline", memories);
    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked[0]!.memory.text).toContain("security pipeline");
    // The tabs memory shares no keywords → excluded.
    expect(ranked.find((r) => r.memory.text.includes("tabs"))).toBeUndefined();
  });

  it("returns [] for an empty query", () => {
    expect(rankMemories("", memories)).toEqual([]);
  });

  it("respects the limit", () => {
    const many = Array.from({ length: 10 }, (_, i) => mem(`security note ${i}`));
    expect(rankMemories("security", many, 2)).toHaveLength(2);
  });

  it("ranks Chinese queries against Chinese memories", () => {
    // Before the CJK tokenizer, every Chinese char was a separator and this
    // returned [] — silently disabling memory injection for CJK sessions.
    const memories = [mem("数据库查询要走索引"), mem("部署前要先跑集成测试")];
    const ranked = rankMemories("数据库查询很慢怎么优化", memories);
    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked[0]!.memory.text).toBe("数据库查询要走索引");
  });
});

describe("keywords (CJK)", () => {
  it("produces non-empty term sets for pure-Chinese text", () => {
    const k = keywords("数据库查询");
    expect(k.size).toBeGreaterThan(0);
  });

  it("handles mixed Chinese/English text", () => {
    const k = keywords("用 vitest 跑测试");
    expect(k.has("vitest")).toBe(true);
    expect(k.size).toBeGreaterThanOrEqual(2);
  });

  it.each([
    ["is unavailable", undefined],
    ["returns the entire run", wordSegmenter((text) => [text])],
    ["returns only individual characters", wordSegmenter((text) => [...text])],
  ])("falls back to bigrams when Intl.Segmenter %s", async (_description, segmenter) => {
    await withSegmenter(segmenter, (fresh) => {
      const relevant = mem("数据库查询要走索引");
      const ranked = fresh.rankMemories("数据库查询很慢怎么优化", [
        mem("部署前要先跑集成测试"),
        relevant,
      ]);
      expect(ranked.map(({ memory }) => memory)).toEqual([relevant]);
      expect(fresh.keywords("我们，可以，数据库查询 + Vitest and")).toEqual(
        new Set(["数据", "据库", "库查", "查询", "vitest"]),
      );
    });
  });

  it("keeps word boundaries and stopwords with a working Chinese segmenter", async () => {
    const segmenter = wordSegmenter(
      (text) => text.match(/数据库|查询|需要|优化|我们|可以|./g) ?? [],
    );
    await withSegmenter(segmenter, (fresh) => {
      expect(fresh.keywords("我们可以数据库查询 + Vitest and")).toEqual(
        new Set(["数据库", "查询", "vitest"]),
      );
      expect(fresh.keywords("数据库")).toEqual(new Set(["数据库"]));
      expect(fresh.keywords("甲乙丙")).toEqual(new Set());
    });
  });
});

describe("rankSkills", () => {
  it("surfaces the most relevant skill by name+description overlap", () => {
    const ranked = rankSkills("please do a security review of this branch", skills);
    expect(ranked[0]!.skill.name).toBe("security-review");
  });

  it("returns [] when nothing overlaps", () => {
    expect(rankSkills("xyzzy plugh", skills)).toEqual([]);
  });
});

describe("renderPrefetchAttachment", () => {
  it("wraps memories and skills in a system-reminder", () => {
    const out = renderPrefetchAttachment({
      memories: [{ memory: mem("Use Vitest"), score: 1 }],
      skills: [{ skill: skills[0]!, score: 2 }],
    });
    expect(out).toContain("<system-reminder>");
    expect(out).toContain("Use Vitest");
    expect(out).toContain("security-review");
  });

  it("returns null when there is nothing to show", () => {
    expect(renderPrefetchAttachment({ memories: [], skills: [] })).toBeNull();
  });
});

describe("startPrefetch", () => {
  it("ranks both sources and degrades to empty on a throwing source", async () => {
    const result = await startPrefetch({
      query: "security review",
      memories: () => {
        throw new Error("disk gone");
      },
      skills: () => skills,
    });
    expect(result.memories).toEqual([]);
    expect(result.skills[0]!.skill.name).toBe("security-review");
  });
});
