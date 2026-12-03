// ============================================================
// CLI input reader — readline wrapper with EOF-safe semantics
// ============================================================
// readline.question throws ERR_USE_AFTER_CLOSE if stdin has already closed
// (piped input drained, Ctrl+D, etc.). It also behaves poorly for automated
// multi-line pipes because the stream may close before the next question is
// issued. This wrapper consumes readline's `line` events into a queue so both
// real TTY input and `printf '...\n...' | node dist/cli.js` work reliably.
// ============================================================

import { addAbortListener } from "node:events";
import type * as readline from "node:readline";
import type { ScheduledInput } from "./tools/extended/schedule-scope.js";

export type ReplInput = string | ScheduledInput;

export interface CliInputReader {
  askQuestion(prompt: string, signal?: AbortSignal): Promise<string | null>;
  readInput(): Promise<ReplInput | null>;
  isClosed(): boolean;
  /**
   * Inject a line as if the user had typed it (scheduler delivery). When the
   * REPL is idle the pending readInput waiter resolves with the line; when
   * nobody is waiting it is unshifted so the next readInput returns it first.
   * Callers must NOT inject while a permission/question prompt is pending —
   * that would answer the prompt with the injected line.
   */
  inject(line: ReplInput): void;
}

export function createCliInputReader(rl: readline.Interface): CliInputReader {
  let stdinClosed = false;
  const queue: ReplInput[] = [];
  const waiters: Array<{ acceptScheduled: boolean; resolve(line: ReplInput | null): void }> = [];

  const flushWaiter = (line: string | null): void => {
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(line);
    else if (line !== null) queue.push(line);
  };

  rl.on("line", (line) => flushWaiter(line));
  rl.on("close", () => {
    stdinClosed = true;
    while (waiters.length > 0) {
      waiters.shift()!.resolve(null);
    }
  });

  const readLine = (
    prompt: string,
    acceptScheduled: boolean,
    signal?: AbortSignal,
  ): Promise<ReplInput | null> => {
    if (signal?.aborted) return Promise.resolve(null);
    if (prompt) process.stdout.write(prompt);
    const next = queue.findIndex((item) => acceptScheduled || typeof item === "string");
    if (next >= 0) return Promise.resolve(queue.splice(next, 1)[0]!);
    if (stdinClosed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const listener =
        signal &&
        addAbortListener(signal, () => {
          const index = waiters.indexOf(waiter);
          if (index < 0) return;
          waiters.splice(index, 1);
          waiter.resolve(null);
        });
      const waiter = {
        acceptScheduled,
        resolve: (line: ReplInput | null) => {
          listener?.[Symbol.dispose]();
          resolve(line);
        },
      };
      waiters.push(waiter);
    });
  };

  const askQuestion = async (prompt: string, signal?: AbortSignal): Promise<string | null> => {
    const result = await readLine(prompt, false, signal);
    return typeof result === "string" ? result : null;
  };

  const readInput = async (): Promise<ReplInput | null> => {
    const first0 = await readLine("\n> ", true);
    if (typeof first0 !== "string") return first0;
    let first = first0;
    if (!first) return first;

    const lines: string[] = [];
    let inFence = /^```/.test(first.trimStart());

    const continues = (line: string) => line.endsWith("\\");
    let pendingContinuation = continues(first) && !inFence;
    if (pendingContinuation) first = first.slice(0, -1);
    lines.push(first);

    while (inFence || pendingContinuation) {
      const next = await askQuestion(inFence ? "… " : "… ");
      if (next === null) break;
      if (inFence) {
        lines.push(next);
        if (/^```/.test(next.trimStart())) inFence = false;
      } else {
        pendingContinuation = continues(next);
        lines.push(pendingContinuation ? next.slice(0, -1) : next);
      }
    }

    return lines.join("\n");
  };

  return {
    askQuestion,
    readInput,
    isClosed: () => stdinClosed,
    inject(line: ReplInput): void {
      if (!line) return;
      const waiter = waiters.findIndex(
        ({ acceptScheduled }) => acceptScheduled || typeof line === "string",
      );
      if (waiter >= 0) waiters.splice(waiter, 1)[0]!.resolve(line);
      else queue.unshift(line);
    },
  };
}
