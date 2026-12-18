import { beginUserTurn } from "../checkpoint.js";
import type { LoopOptions, Message } from "../types.js";
import { activeWorkspace } from "../worktrees.js";
import type { LoopState } from "./loop-state.js";

/**
 * Inject queued type-ahead input as follow-up user messages (M36, kernel §9).
 * Only real input opens a new checkpoint boundary.
 * Async because the TUI's drain executes queued `!cmd` shell lines at the
 * injection point; items may be pre-built ContentBlock[] (expanded chips).
 */
export async function injectQueuedInput(
  messages: Message[],
  drain?: LoopOptions["drainQueuedInput"],
  toolContext?: LoopOptions["toolContext"],
): Promise<boolean> {
  if (!drain) return false;
  const queued = await drain();
  if (queued.length === 0) return false;
  for (const item of queued) {
    const msg: Message = {
      role: "user",
      content: typeof item === "string" ? [{ type: "text", text: item }] : item,
    };
    const sid = toolContext?.sessionId;
    if (sid)
      beginUserTurn(sid, msg, activeWorkspace(sid, toolContext?.workspaceRoot ?? process.cwd()));
    messages.push(msg);
  }
  return true;
}

/**
 * Inject pending background completion notifications as one user message
 * (M41). Returns true when a notification was injected (the caller should
 * continue the turn); false when nothing is pending or the continuation
 * budget `maxContinuations` is exhausted (notifications stay queued and are
 * delivered with the next user turn instead).
 */
export function injectNotifications(
  messages: Message[],
  drain: (() => string[]) | undefined,
  state: LoopState,
  maxContinuations: number,
): boolean {
  if (!drain) return false;
  if (state.notificationContinuations >= maxContinuations) return false;
  const notifications = drain();
  if (notifications.length === 0) return false;
  const msg: Message = {
    role: "user",
    synthetic: true,
    content: notifications.map((text) => ({ type: "text", text }) as const),
  };
  messages.push(msg);
  return true;
}
