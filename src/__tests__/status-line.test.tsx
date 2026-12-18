// ============================================================
// Tests: StatusLine + status label (M23.2 / M23.3)
// ============================================================

import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { StatusLine, shimmerParts } from "../tui/StatusLine.js";
import { required } from "./fixtures/required.js";

describe("shimmerParts", () => {
  it("reconstructs the original label from its three spans", () => {
    const label = "Reading App.tsx";
    const { before, shimmer, after } = shimmerParts(label, 0);
    expect(before + shimmer + after).toBe(label);
  });
});

describe("StatusLine", () => {
  it("renders the label, an elapsed clock, and a token count", () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const { lastFrame } = render(
        <StatusLine
          label="Reading App.tsx"
          startedAt={now - 16_000}
          tokens={1234}
          activityAt={now}
        />,
      );
      expect(lastFrame()).toContain("Reading App.tsx (16s · ↑ 1.2k tokens)");
    } finally {
      clock.mockRestore();
    }
  });

  it("omits the token suffix when tokens is zero", () => {
    const { lastFrame } = render(
      <StatusLine label="Thinking" startedAt={Date.now()} tokens={0} activityAt={Date.now()} />,
    );
    const frame = required(lastFrame());
    expect(frame).toContain("Thinking");
    expect(frame).not.toContain("tokens");
  });

  it("thinking phase shows the turn's sampled verb (official, mount-once)", () => {
    const { lastFrame } = render(
      <StatusLine
        label="Thinking"
        startedAt={1_700_000_000_000}
        tokens={0}
        activityAt={Date.now()}
        cycleVerbs
      />,
    );
    const frame = required(lastFrame());
    // The verb is deterministic for the seed; whatever it is, it ends with the
    // official ellipsis and is NOT the static label.
    expect(frame).toContain("…");
    expect(frame).not.toContain("Thinking");
  });
});
