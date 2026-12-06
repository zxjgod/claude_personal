import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ToolResult } from "../../types.js";

interface ShellCommand {
  command: string;
  args: string[];
  cwd: string;
  shell?: string;
  reportExit?: boolean;
}

interface ShellExit {
  exitCode: number | null;
  error?: string;
  cleanupWarning?: string;
}

/** Wait for close so even the last bytes from a failed command reach the caller. */
export function waitForShellExit(child: ChildProcess): Promise<ShellExit> {
  return new Promise((resolve) => {
    let failure: string | undefined;
    let unconfirmed: ShellExit | undefined;
    child.on("message", (message) => {
      if (
        !message ||
        typeof message !== "object" ||
        !("type" in message) ||
        message.type !== "shell_exit"
      )
        return;
      if ("spawnError" in message && typeof message.spawnError === "string") {
        failure = `Could not start shell: ${message.spawnError}`;
      } else if ("signal" in message && typeof message.signal === "string") {
        failure = `Command terminated by signal ${message.signal}`;
      } else if ("cleanupWarning" in message && typeof message.cleanupWarning === "string") {
        unconfirmed = {
          exitCode:
            "exitCode" in message && typeof message.exitCode === "number" ? message.exitCode : null,
          cleanupWarning: message.cleanupWarning,
        };
      }
    });
    child.once("error", (error) => {
      failure = child.pid
        ? `Shell supervisor failed: ${error.message}`
        : `Could not start shell supervisor: ${error.message}`;
    });
    child.once("close", (exitCode, signal) => {
      if (unconfirmed) return resolve(unconfirmed);
      if (failure) return resolve({ exitCode: null, error: failure });
      if (signal)
        return resolve({
          exitCode: null,
          error: `Shell supervisor terminated by signal ${signal}`,
        });
      // Older helpers report only the supervisor's close status. Attribute no
      // additional meaning to a numeric exit code or to application stderr.
      resolve({ exitCode });
    });
  });
}

export function foregroundShellResult(
  exit: ShellExit,
  stdout: string,
  stderr: string,
  options: { aborted: boolean; timedOut: boolean; timeout: number; truncated: boolean },
): ToolResult {
  const { aborted, timedOut, timeout, truncated } = options;
  const output = [stdout, stderr, exit.cleanupWarning].filter(Boolean).join("\n");
  const metadata = { exitCode: exit.exitCode };
  if (aborted) {
    return {
      content: output ? `Command aborted.\n${output}` : "Command aborted.",
      truncated,
      metadata: { ...metadata, aborted: true },
    };
  }
  if (timedOut) {
    const error = `Command timed out (${timeout / 1000}s)`;
    return {
      content: output || error,
      truncated,
      error,
      metadata: { ...metadata, timedOut: true },
    };
  }
  let error = exit.error;
  if (!error && exit.exitCode !== 0) {
    error =
      exit.exitCode === null
        ? "Command ended without an exit status"
        : `Command failed (exit code: ${exit.exitCode})`;
  }
  if (truncated)
    error = [error, "Command output exceeded the 10MB limit"].filter(Boolean).join("\n");
  return { content: output || "(no output)", truncated, error, metadata };
}

export function startOwnedShell(command: ShellCommand) {
  const supervisor = [
    "./background-shell.mjs",
    "../background-shell.mjs",
    "../../background-shell.mjs",
  ]
    .map((relative) => fileURLToPath(new URL(relative, import.meta.url)))
    .find(existsSync);
  if (!supervisor) return undefined;

  const child = spawn(process.execPath, [supervisor], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const send = (message: object) => {
    if (child.connected) child.send(message, () => {});
  };
  send({ type: "start", ...command });
  return { child, killTree: () => send({ type: "stop" }) };
}
