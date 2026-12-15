import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createCanvas } from "@napi-rs/canvas";
import { afterEach, beforeEach, expect, it } from "vitest";
import { agentLoop } from "../agent-loop.js";
import { convertMessagesToAnthropic } from "../anthropic-adapter.js";
import { parseCliArgs } from "../cli-args.js";
import { WorkerBudget } from "../delegation-budget.js";
import { headlessInputs } from "../headless.js";
import { createModelCaller } from "../llm-adapter.js";
import { audioBlock, readMediaAttachment } from "../media-attachment.js";
import { prepareMultimodalMessages, supportsAudioInput } from "../multimodal.js";
import { ReadTool } from "../tools/core/read.js";
import { expandPromptRefs } from "../tools/utils/file-refs.js";
import type { ContentBlock, Message, ModelCaller, ModelConfig } from "../types.js";
import { makePdf } from "./fixtures/pdf.js";

const audioModel: ModelConfig = { provider: "openai", model: "gpt-audio", apiKey: "unused" };
const visionModel: ModelConfig = { provider: "anthropic", model: "vision", apiKey: "unused" };
const mixedModel: ModelConfig = {
  provider: "custom",
  model: "multimodal",
  apiKey: "unused",
  options: { supportsAudio: true },
};

function wave() {
  const wav = Buffer.alloc(44 + 3200);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.sin(i * 0.08) * 5000, i);
  return wav;
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccr-media-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("checks a PDF's rendered pages against the hard limit while keeping the original for text fallback", async () => {
  const pdf = Buffer.from(makePdf(5).toString().replaceAll("200 200", "800 800"));
  const messages: Message[] = [
    {
      role: "user",
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") },
        },
      ],
    },
  ];
  const original = messages[0];
  const seen: string[] = [];
  const caller: ModelCaller = async function* (request) {
    const user = request[0];
    if (user?.role === "user") seen.push(...user.content.map((block) => block.type));
    yield { type: "text_delta", delta: "done" };
    yield { type: "done", usage: { input_tokens: 30, output_tokens: 2 }, finish_reason: "stop" };
  };
  const opts = {
    systemPrompt: "sys",
    maxTurns: 1,
    autoCompactThreshold: Number.POSITIVE_INFINITY,
    contextHardLimit: 2000,
  };
  const errors: string[] = [];
  for await (const event of agentLoop(messages, [], caller, visionModel, opts)) {
    if (event.type === "error") errors.push(String(event.error));
  }
  expect(errors.join(" ")).toContain("hard limit");
  expect(seen).toEqual([]);
  for await (const event of agentLoop(
    messages,
    [],
    caller,
    { ...visionModel, options: { supportsImages: false } },
    opts,
  )) {
    if (event.type === "error") throw event.error;
  }
  expect(seen).toEqual(["text"]);
  expect(messages[0]).toBe(original);
});

it("rejects a PDF before a direct partial report can exceed a worker budget", async () => {
  const pdf = Buffer.from(makePdf(5).toString().replaceAll("200 200", "800 800"));
  const messages: Message[] = [
    {
      role: "user",
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") },
        },
      ],
    },
  ];
  const budget = new WorkerBudget({ CCR_AGENT_MAX_TOKENS: "2000" });
  let called = false;
  let blocked = false;
  const caller = budget.guard(
    async function* () {
      called = true;
      yield { type: "done", usage: { input_tokens: 100, output_tokens: 1 }, finish_reason: "stop" };
    },
    () => {
      blocked = true;
    },
  );
  for await (const event of caller(messages, [], "summary", visionModel))
    expect(event.type).toBe("error");
  expect(called).toBe(false);
  expect(blocked).toBe(true);
  expect(budget.remaining()).toEqual({ remainingTokens: 2000 });
});

it("validates recordings and reports incompatible models without reading them as text", async () => {
  const path = join(root, "voice.wav");
  const wav = wave();
  writeFileSync(path, wav);
  expect(supportsAudioInput({ ...audioModel, options: { supportsAudio: false } })).toBe(false);
  await expect(readMediaAttachment(path, visionModel)).rejects.toThrow(/does not accept audio/);
  const refs = await expandPromptRefs("听 @voice.wav", root, visionModel);
  expect(refs.blocks).toEqual([]);
  expect(refs.notes.join("")).toContain("does not accept audio");
  expect(() => audioBlock(wav.subarray(0, 60), "audio/wav")).toThrow();
  expect(() => audioBlock(wav, "audio/mpeg")).toThrow();
  expect(() => audioBlock(Buffer.from("ID3\0\0\0\0\0\0\0not an mp3"), "audio/mpeg")).toThrow();
  const mp3 = Buffer.alloc(417);
  mp3.set([0xff, 0xfb, 0x90, 0x64]);
  expect(audioBlock(mp3, "audio/mp3").source.media_type).toBe("audio/mpeg");
});

it("preserves labels and order for audio and PDF pages in a real OpenAI-compatible request", async () => {
  const wav = wave();
  writeFileSync(join(root, "录音.wav"), wav);
  writeFileSync(join(root, "设计 v2.pdf"), makePdf(2));
  const { blocks } = await expandPromptRefs('对比 @录音.wav @"设计 v2.pdf"', root, mixedModel);
  expect(blocks.map((b) => b.type)).toEqual([
    "text",
    "text",
    "audio",
    "text",
    "text",
    "image",
    "image",
  ]);
  let received: { messages: { content: unknown[] }[] } | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    received = JSON.parse(Buffer.concat(chunks).toString());
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const config = { ...mixedModel, baseURL: `http://127.0.0.1:${address.port}` };
    const history: Message[] = [{ role: "user", content: blocks }];
    const events = [];
    for await (const event of createModelCaller(config)(
      history,
      [],
      "system",
      config,
      AbortSignal.timeout(6000),
    ))
      events.push(event);
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(received?.messages.at(-1)?.content).toMatchObject([
      { type: "text", text: expect.stringContaining("录音.wav") },
      { type: "text" },
      { type: "input_audio", input_audio: { format: "wav", data: wav.toString("base64") } },
      { type: "text", text: expect.stringContaining("设计 v2.pdf") },
      { type: "text", text: expect.stringContaining("Page 2 content") },
      { type: "image_url", image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } },
      { type: "image_url", image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } },
    ]);
    const safe = await prepareMultimodalMessages(history, {
      ...visionModel,
      options: { supportsAudio: true },
    });
    const wire = JSON.stringify(convertMessagesToAnthropic(safe));
    expect(wire).toContain("Audio omitted");
    expect(wire).not.toContain(wav.toString("base64"));
    expect(wire).toContain('"type":"image"');
    expect(await prepareMultimodalMessages(history, mixedModel)).toEqual(history);
    expect(history[0]?.content).toContainEqual(audioBlock(wav, "audio/wav"));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it("keeps ordered SDK audio and PDF content, then adapts the same history for different model capabilities", async () => {
  const audio = audioBlock(wave(), "audio/wav");
  const content = [
    audio,
    { type: "text", text: "Compare with this page" },
    {
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: makePdf().toString("base64") },
    },
  ];
  const input = Readable.from([
    JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n",
  ]);
  const iterator = headlessInputs(parseCliArgs(["-p", "--input-format", "stream-json"]), input);
  const { value } = await iterator.next();
  if (!Array.isArray(value)) throw new Error("Lost media blocks");
  const history: Message[] = [{ role: "user", content: value }];
  const textOnly = { ...audioModel, options: { supportsAudio: false } };
  const text = await prepareMultimodalMessages(history, textOnly);
  expect(JSON.stringify(text)).toContain("Audio omitted");
  expect(JSON.stringify(text)).toContain("Page 1 content");
  const withAudio = await prepareMultimodalMessages(history, audioModel);
  expect(withAudio[0]?.content).toContainEqual(audio);
  expect(JSON.stringify(withAudio)).not.toContain("Audio omitted");
  const withImages = await prepareMultimodalMessages(history, visionModel);
  expect(withImages[0]?.content).toContainEqual(expect.objectContaining({ type: "image" }));
  await iterator.return(undefined);
});

it("keeps parallel tool attachments associated with their calls in the next model round", async () => {
  writeFileSync(join(root, "clip.wav"), wave());
  writeFileSync(join(root, "preview.png"), createCanvas(3, 2).toBuffer("image/png"));
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "Inspect both files" }] },
  ];
  let next: ContentBlock[] = [];
  const caller: ModelCaller = async function* (history) {
    const usage = { input_tokens: 1, output_tokens: 1 };
    if (history.length === 1) {
      for (const file of ["preview.png", "clip.wav"]) {
        yield { type: "tool_use", id: file, name: "Read", input: { file_path: join(root, file) } };
      }
      yield { type: "done", usage, finish_reason: "tool_calls" };
    } else {
      const last = history.at(-1);
      if (last?.role === "user" && last.synthetic) next = last.content;
      yield { type: "done", usage, finish_reason: "stop" };
    }
  };
  for await (const event of agentLoop(messages, [ReadTool], caller, mixedModel, {
    systemPrompt: "inspect",
    maxTurns: 2,
    speculation: false,
    toolContext: { workspaceRoot: root, sessionId: "media-test", permissionMode: "default" },
  })) {
    if (event.type === "error") throw event.error;
  }
  expect(next).toMatchObject([
    { type: "text", text: expect.stringContaining("preview.png") },
    { type: "image" },
    { type: "text", text: expect.stringContaining("clip.wav") },
    { type: "audio" },
  ]);
});
