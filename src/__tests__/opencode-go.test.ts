import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientOptions } from "openai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countTokensAnthropic } from "../anthropic-adapter.js";
import { createSessionModels } from "../cli-model.js";
import { createModelCaller, resolveProviderConfig } from "../llm-adapter.js";
import * as multimodal from "../multimodal.js";
import { isOpenCodeGoEndpoint, openCodeGoRequestOptions } from "../opencode-go.js";
import { applyProfile, resolveFastModelConfig } from "../provider-profiles.js";
import { createModelView } from "../query/turn-context.js";
import { runModelPicker } from "../tui/model-picker-flow.js";
import { TuiStore } from "../tui/store.js";
import type { Message, ModelCaller, ModelConfig } from "../types.js";
import { APP_VERSION } from "../version.js";

// Let both real SDKs assemble headers and parse SSE. OpenAI 4 normally uses
// its own node-fetch, so point it to the same network-free transport.
vi.mock("openai", async (load) => {
  const { default: OpenAI } = await load<typeof import("openai")>();
  return {
    default: class extends OpenAI {
      constructor(options: ClientOptions) {
        super({ ...options, fetch: globalThis.fetch as unknown as ClientOptions["fetch"] });
      }
    },
  };
});

const go = "https://opencode.ai/inference/go";
const legacy = "https://opencode.ai/zen/go";
const chat = `${go}/openai/v1`;
const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "hello" }] }];
const userAgent = `claude-code-replica/${APP_VERSION}`;
const seen: { url: string; headers: Headers }[] = [];
const session = (config: ModelConfig) =>
  openCodeGoRequestOptions(config).headers?.["x-opencode-session"];

function fixture(): ModelConfig {
  return {
    provider: "anthropic",
    model: "k3.1-pro",
    baseURL: "https://relay.example.test",
    apiKey: "original",
    options: { betas: ["context-1m-2025-08-07"] },
  };
}

async function send(config: ModelConfig, caller: ModelCaller = createModelCaller(config)) {
  const events = [];
  for await (const event of caller(messages, [], "offline", config, AbortSignal.timeout(5000))) {
    if (event.type === "error") throw event.error;
    events.push(event);
  }
  expect(events.at(-1)?.type).toBe("done");
  const request = seen.at(-1);
  if (!request) throw Error("Missing provider request");
  return request;
}

beforeEach(() => {
  seen.length = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push({ url: request.url, headers: request.headers });
    if (request.url.endsWith("/count_tokens")) return Response.json({ input_tokens: 9 });
    const events = request.url.endsWith("/messages")
      ? [
          {
            type: "message_start",
            message: {
              id: "test",
              type: "message",
              role: "assistant",
              content: [],
              model: "fixture",
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 1 },
          },
          { type: "message_stop" },
        ]
          .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          .join("")
      : 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    return new Response(events, { headers: { "content-type": "text/event-stream" } });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("OpenCode Go session routing", () => {
  it("attaches the live conversation on profile switches and drops Go headers on switch-back", async () => {
    const config = fixture();
    let id = "user-supplied-session";
    config.getSessionId = () => id;
    const { callModel } = createSessionModels(config, "default", () => process.cwd());
    const initial = await send(config, callModel);
    expect(initial.headers.has("x-opencode-session")).toBe(false);
    const profile = {
      name: "deepseek-v4.1-flash",
      model: "deepseek-v4.1-flash",
      provider: "anthropic" as const,
      baseURL: legacy,
      apiKey: "go-test",
    };
    const root = mkdtempSync(join(tmpdir(), "ccr-opencode-go-"));
    try {
      mkdirSync(join(root, ".claude"));
      writeFileSync(
        join(root, ".claude", "providers.json"),
        JSON.stringify({ profiles: [profile] }),
      );
      const store = new TuiStore("anthropic/k3.1-pro");
      const picked = runModelPicker(store, config, root);
      const overlay = store.getSnapshot().overlay;
      if (overlay?.kind !== "modelPicker") throw Error("Missing picker");
      overlay.resolve("profile:0");
      await picked;
      expect(store.getSnapshot().modelLabel).toBe("anthropic/deepseek-v4.1-flash");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const first = await send(config, callModel);
    const token = first.headers.get("x-opencode-session");
    expect(first.url).toBe(`${legacy}/v1/messages`);
    expect(token).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(token).not.toContain(id);
    expect(first.headers.get("user-agent")).toBe(userAgent);
    expect(first.headers.get("anthropic-beta")).toBe("context-1m-2025-08-07");
    expect(first.headers.get("x-api-key")).toBe("go-test");
    expect(
      (await send(multimodal.forModel(config, "alternate"), callModel)).headers.get(
        "x-opencode-session",
      ),
    ).toBe(token);
    expect(await countTokensAnthropic(config, "offline", messages, [])).toBe(9);
    expect(seen.at(-1)?.url).toBe(`${legacy}/v1/messages/count_tokens`);
    expect(seen.at(-1)?.headers.get("x-opencode-session")).toBe(token);
    applyProfile(config, { ...profile, baseURL: "https://relay.example.test", apiKey: "original" });
    const other = await send(config, callModel);
    expect(other.headers.get("user-agent")).toBe(initial.headers.get("user-agent"));
    expect(other.headers.get("x-api-key")).toBe("original");
    expect(other.headers.has("x-opencode-session")).toBe(false);
    expect(await countTokensAnthropic(config, "offline", messages, [])).toBe(9);
    expect(seen.at(-1)?.headers.has("x-opencode-session")).toBe(false);
    applyProfile(config, { ...profile, baseURL: `${go}/anthropic` });
    expect((await send(config, callModel)).headers.get("x-opencode-session")).toBe(token);
    id = "different";
    expect(session(config)).not.toBe(token);
    expect(
      session(resolveProviderConfig({ ...config, getSessionId: () => "user-supplied-session" })),
    ).toBe(token);
  });

  it("supports Chat Completions and a cross-provider fast model without altering other hosts", async () => {
    const main = { ...fixture(), getSessionId: () => "chat-session" };
    vi.stubEnv("CCR_FAST_MODEL", "custom/fast");
    vi.stubEnv("CCR_FAST_MODEL_API_KEY", "fast-test");
    vi.stubEnv("CCR_FAST_MODEL_BASE_URL", chat);
    const fast = resolveFastModelConfig(main);
    if (!fast) throw Error("Missing fast model");
    const request = await send(fast);
    expect(request.url).toBe(`${chat}/chat/completions`);
    expect(request.headers.get("authorization")).toBe("Bearer fast-test");
    expect(request.headers.get("user-agent")).toBe(userAgent);
    expect(request.headers.get("x-opencode-session")).toBe(session({ ...main, baseURL: legacy }));
    const other = await send({
      ...fast,
      provider: "deepseek",
      baseURL: "https://api.deepseek.com/v1",
    });
    expect(other.headers.has("x-opencode-session")).toBe(false);
    expect(other.headers.get("user-agent")).not.toBe(userAgent);
  });

  it.each([
    "openai",
    "anthropic",
  ] as const)("keeps %s credentials, headers and destination together during an in-flight switch", async (provider) => {
    const config: ModelConfig = { ...fixture(), provider, getSessionId: () => "live" };
    const ordinary = config.baseURL;
    const anthropic = provider === "anthropic";
    const baseURL = anthropic ? legacy : chat;
    const path = anthropic ? "/v1/messages" : "/chat/completions";
    const keyHeader = anthropic ? "x-api-key" : "authorization";
    const startGo = { name: "go", model: config.model, baseURL, apiKey: "go" };
    const leaveGo = { ...startGo, name: "other", baseURL: ordinary, apiKey: config.apiKey };
    const prepare = vi.spyOn(multimodal, "prepareMultimodalMessages");
    prepare.mockImplementationOnce(async (input) => {
      applyProfile(config, startGo);
      return input;
    });
    const first = await send(config);
    expect(first.url).toBe(`${ordinary}${path}`);
    expect(first.headers.has("x-opencode-session")).toBe(false);
    expect(first.headers.get(keyHeader)).toBe(anthropic ? "original" : "Bearer original");
    const token = session(config);
    expect(token).toBeTruthy();
    prepare.mockImplementationOnce(async (input) => {
      applyProfile(config, leaveGo);
      return input;
    });
    const second = await send(config);
    expect(second.url).toBe(`${baseURL}${path}`);
    expect(second.headers.get("x-opencode-session")).toBe(token);
    expect(second.headers.get(keyHeader)).toBe(anthropic ? "go" : "Bearer go");
  });

  it("keeps anonymous requests stable even when usage accounting copies the config", async () => {
    const config = { ...fixture(), baseURL: legacy, onModelUsage: vi.fn() };
    const caller = createModelCaller(config);
    const first = await send(config, caller);
    const token = first.headers.get("x-opencode-session");
    expect(token).toBeTruthy();
    expect((await send(config, caller)).headers.get("x-opencode-session")).toBe(token);
    expect(config.onModelUsage).toHaveBeenCalledTimes(2);
    expect(session(config)).toBe(token);
  });

  it("keeps separate concurrent worker identities without changing the parent config", async () => {
    const config = { ...fixture(), baseURL: legacy, getSessionId: () => "parent" };
    const parent = session(config);
    const observed = new Map<string, string | undefined>();
    const run = async (id: string) => {
      const caller: ModelCaller = async function* (_messages, _tools, _prompt, cfg) {
        observed.set(id, session(cfg));
        yield { type: "text_delta", delta: "ok" };
      };
      const view = createModelView(messages, caller, {
        systemPrompt: "offline",
        toolContext: { sessionId: id },
      });
      for await (const event of view.safeCallModel(messages, [], "", config)) {
        expect(event.type).toBe("text_delta");
      }
    };
    await Promise.all([run("worker-a"), run("worker-b")]);
    expect(new Set([parent, ...observed.values()]).size).toBe(3);
    expect(session(config)).toBe(parent);
  });

  it("scopes the anonymous fallback to one config and accepts both Go URL layouts", () => {
    const bare = { ...fixture(), baseURL: legacy };
    const token = session(bare);
    expect(token).toBeTruthy();
    expect(session(bare)).toBe(token);
    expect(session({ ...bare })).not.toBe(token);
    for (const url of [legacy, `${legacy}/v1/`, go, chat, `${go}/anthropic/`]) {
      expect(isOpenCodeGoEndpoint(url)).toBe(true);
    }
  });

  it("ignores unrelated providers, non-Go products, lookalikes and invalid URLs", () => {
    const getSessionId = vi.fn(() => "private");
    for (const baseURL of [
      undefined,
      "not a url",
      "https://opencode.ai/inference/openai/v1",
      "https://opencode.ai/zen/v1",
      "https://opencode.ai.example.test/zen/go",
      "https://example.test/zen/go",
      "https://opencode.ai@other.example/zen/go",
      "https://user@opencode.ai/zen/go",
      "http://opencode.ai/zen/go",
      "https://opencode.ai:4000/zen/go",
      `${legacy}-other`,
      `${go}/extra/path`,
      `${go}?target=elsewhere`,
      `${legacy}#fragment`,
    ]) {
      expect(openCodeGoRequestOptions({ ...fixture(), baseURL, getSessionId })).toEqual({});
    }
    expect(getSessionId).not.toHaveBeenCalled();
  });
});
