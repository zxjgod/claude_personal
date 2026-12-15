import { render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelCommand } from "../commands/model.js";
import type { CommandContext } from "../commands/types.js";
import { applyProfile, loadProviderProfiles, type ProviderProfile } from "../provider-profiles.js";
import { promptSelectMenu } from "../tui/cli-interactive.js";
import { ModelPicker } from "../tui/ModelPicker.js";
import { runModelPicker } from "../tui/model-picker-flow.js";
import { TuiStore } from "../tui/store.js";

vi.mock("../provider-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../provider-profiles.js")>();
  return { ...actual, applyProfile: vi.fn(), loadProviderProfiles: vi.fn() };
});

vi.mock("../tui/cli-interactive.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tui/cli-interactive.js")>();
  return { ...actual, promptSelectMenu: vi.fn() };
});

const RAW_NAME = "relay\x1b[31m";
const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

function makeContext(): CommandContext {
  return {
    messages: [],
    modelConfig: { provider: "openai", model: "gpt-4o", apiKey: "current" },
    callModel: async function* () {},
    workspaceRoot: "/workspace",
    sessionId: "sess-1",
    systemPrompt: "system",
  };
}

function forceStdinTTY(): () => void {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  return () => {
    if (previous) Object.defineProperty(process.stdin, "isTTY", previous);
    else Reflect.deleteProperty(process.stdin, "isTTY");
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("provider picker display and identity", () => {
  it("raw /model --profile selects by the original value", async () => {
    const profile: ProviderProfile = {
      name: RAW_NAME,
      provider: "openai",
      model: "gpt-4o",
      apiKey: "profile-key",
    };
    vi.mocked(loadProviderProfiles).mockReturnValue([profile]);
    vi.mocked(promptSelectMenu).mockImplementation(async (opts) => {
      const option = opts.options[0];
      if (!option) throw new Error("expected a provider option");
      return [option.value ?? option.label];
    });
    const ctx = makeContext();
    const restoreTTY = forceStdinTTY();
    try {
      await modelCommand.run("--profile", ctx);
    } finally {
      restoreTTY();
    }

    const options = vi.mocked(promptSelectMenu).mock.calls[0]?.[0].options ?? [];
    expect(options[0]).toMatchObject({ label: "relay", value: RAW_NAME });
    expect(applyProfile).toHaveBeenCalledWith(ctx.modelConfig, profile);
  });

  it("resolves a saved profile by unique prefix without changing ordinary model ID input", async () => {
    const profile: ProviderProfile = {
      name: "relay-prod",
      provider: "openai",
      model: "gpt-4o",
      apiKey: "profile-key",
    };
    vi.mocked(loadProviderProfiles).mockReturnValue([profile]);
    const ctx = makeContext();
    await modelCommand.run("--profile relay", ctx);
    expect(applyProfile).toHaveBeenCalledWith(ctx.modelConfig, profile);
    await modelCommand.run("local-model", ctx);
    expect(ctx.modelConfig.model).toBe("local-model");
  });

  it("Ink's model picker sanitizes the name and applies the original profile", async () => {
    const profile: ProviderProfile = {
      name: RAW_NAME,
      provider: "openai",
      model: "gpt-4o",
      apiKey: "profile-key",
    };
    vi.mocked(loadProviderProfiles).mockReturnValue([profile]);
    const ctx = makeContext();
    const store = new TuiStore("openai/gpt-4o");
    const pending = runModelPicker(store, ctx.modelConfig, ctx.workspaceRoot);
    const overlay = store.getSnapshot().overlay;
    if (overlay?.kind !== "modelPicker") throw new Error("Model picker did not open");
    const { lastFrame, stdin, unmount } = render(<ModelPicker overlay={overlay} />);
    try {
      await flush();
      expect(lastFrame()).toContain("relay");
      expect(lastFrame()).not.toContain("\x1b[31m");
      stdin.write("\u001b[B\r");
      await pending;
      expect(applyProfile).toHaveBeenLastCalledWith(ctx.modelConfig, profile);
    } finally {
      unmount();
      store.cancelOverlays();
    }
  });
});
