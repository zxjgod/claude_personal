import { createHash, randomUUID } from "node:crypto";
import type { ModelConfig } from "./types.js";
import { APP_VERSION } from "./version.js";

// Recognize only Go's HTTPS origin and API roots. The same host also serves
// pay-as-you-go models, and other providers can use identical model IDs.
export function isOpenCodeGoEndpoint(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    return false;
  }
  return (
    url.origin === "https://opencode.ai" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/(?:zen|inference)\/go(?:\/(?:anthropic|openai))?(?:\/v1)?\/?$/.test(url.pathname)
  );
}

// Direct adapter callers without a CLI session can reuse their config across
// turns. Never share a single fallback ID between independent configurations.
const anonymousSessions = new WeakMap<ModelConfig, string>();

export function openCodeGoConversation(config: ModelConfig): string | undefined {
  if (!isOpenCodeGoEndpoint(config.baseURL)) return undefined;
  const id = config.getSessionId?.();
  if (id) return id;
  let anonymous = anonymousSessions.get(config);
  if (!anonymous) {
    anonymous = randomUUID();
    anonymousSessions.set(config, anonymous);
  }
  return anonymous;
}

export function openCodeGoRequestOptions(config: ModelConfig): {
  headers?: Record<string, string>;
} {
  const id = openCodeGoConversation(config);
  if (!id) return {};
  // Session names can be supplied by users. Derive a stable opaque routing
  // label that survives --resume without exposing the original name.
  const token = createHash("sha256")
    .update("claude-code-replica/opencode-go\0")
    .update(id)
    .digest("hex")
    .slice(0, 32);
  return {
    headers: {
      "User-Agent": `claude-code-replica/${APP_VERSION}`,
      "x-opencode-session": `ses_${token}`,
    },
  };
}
