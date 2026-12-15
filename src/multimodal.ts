import { MAX_PDF_BYTES, readPdf } from "./pdf.js";
import type { ContentBlock, Message, ModelConfig, UserMessage } from "./types.js";

/** Keep explicit CLI overrides across switches, but never leak a profile's
 * capabilities to another model, including a fallback or delegated task. */
export function forModel(
  config: ModelConfig,
  model: string,
  profile?: { supportsImages?: boolean; supportsAudio?: boolean },
): ModelConfig {
  if (!profile && config.model === model) return config;
  const options = { ...config.options };
  delete options.supportsImages;
  delete options.supportsAudio;
  if (typeof profile?.supportsImages === "boolean") options.supportsImages = profile.supportsImages;
  if (typeof profile?.supportsAudio === "boolean") options.supportsAudio = profile.supportsAudio;
  return {
    ...config,
    model,
    ...(config.options || Object.keys(options).length ? { options } : {}),
  };
}

export function inputCapabilitySource(config: ModelConfig, kind: "Images" | "Audio"): string {
  if (kind === "Audio" && config.provider === "anthropic") return "protocol";
  if (typeof config.options?.[`globalSupports${kind}`] === "boolean") return "environment";
  return typeof config.options?.[`supports${kind}`] === "boolean" ? "configured" : "inferred";
}

/** Unknown models keep the vision path; custom deployments can override it. */
export function supportsImageInput(config?: ModelConfig): boolean {
  if (typeof config?.options?.globalSupportsImages === "boolean")
    return config.options.globalSupportsImages;
  if (typeof config?.options?.supportsImages === "boolean") return config.options.supportsImages;
  const model = config?.model.toLowerCase() ?? "";
  if (AUDIO_MODEL.test(model)) return false;
  return !/^(deepseek-chat|deepseek-reasoner|deepseek-r1(?:-|$)|o1-mini(?:-|$)|o3-mini(?:-|$)|gpt-3\.5(?:-|$)|moonshot-v1(?:-|$)|glm-4-plus$|qwen-plus$|qwen-turbo$)/.test(
    model,
  );
}

const AUDIO_MODEL = /^(?:gpt-audio|gpt-4o(?:-mini)?-audio-preview)(?:-|$)/i;

export function supportsAudioInput(config?: ModelConfig): boolean {
  if (!config || config.provider === "anthropic") return false;
  if (typeof config.options?.globalSupportsAudio === "boolean")
    return config.options.globalSupportsAudio;
  if (typeof config.options?.supportsAudio === "boolean") return config.options.supportsAudio;
  return AUDIO_MODEL.test(config.model);
}

const preparedCache = new WeakMap<UserMessage, Map<number, UserMessage>>();

/** Convert legacy PDF attachments at the API boundary, including resumed sessions. */
export async function prepareMultimodalMessages(
  messages: Message[],
  config: ModelConfig,
  signal?: AbortSignal,
): Promise<Message[]> {
  const vision = supportsImageInput(config);
  const audio = supportsAudioInput(config);
  const capabilities = Number(vision) + 2 * Number(audio);
  const out: Message[] = [];
  for (const message of messages) {
    signal?.throwIfAborted();
    if (
      message.role !== "user" ||
      !message.content.some(
        (block) =>
          (block.type === "image" && (!vision || block.source.media_type === "application/pdf")) ||
          (block.type === "audio" && !audio),
      )
    ) {
      out.push(message);
      continue;
    }
    const cached = preparedCache.get(message)?.get(capabilities);
    if (cached) {
      out.push(cached);
      continue;
    }
    const content: ContentBlock[] = [];
    for (const block of message.content) {
      if (block.type === "image" && block.source.media_type === "application/pdf") {
        try {
          if (block.source.type !== "base64" || !block.source.data)
            throw new Error(
              "Only embedded PDF data can be converted locally; read the local PDF again.",
            );
          if (block.source.data.length > Math.ceil(MAX_PDF_BYTES / 3) * 4)
            throw new Error("PDF attachment exceeds the local processing limit.");
          const result = await readPdf(Buffer.from(block.source.data, "base64"), {
            renderImages: vision,
            signal,
          });
          content.push(
            { type: "text", text: `Converted PDF attachment:\n${result.content}` },
            ...(result.images ?? []),
          );
        } catch (error) {
          signal?.throwIfAborted();
          content.push({
            type: "text",
            text: `[PDF attachment could not be processed: ${error instanceof Error ? error.message : String(error)}. Its content has not been inspected. Read the local PDF again with a small pages range.]`,
          });
        }
      } else if (block.type === "audio" && !audio) {
        content.push({
          type: "text",
          text: "[Audio omitted: this model does not accept audio. The recording has not been heard or transcribed.]",
        });
      } else if (block.type === "image" && !vision) {
        content.push({
          type: "text",
          text: "[Image omitted: the current model is configured for text input only. The image has not been inspected; switch to a vision model to read it.]",
        });
      } else content.push(block);
    }
    const prepared: UserMessage = { ...message, content };
    const cache = preparedCache.get(message) ?? new Map<number, UserMessage>();
    cache.set(capabilities, prepared);
    preparedCache.set(message, cache);
    out.push(prepared);
  }
  return out.some((message, index) => message !== messages[index]) ? out : messages;
}
