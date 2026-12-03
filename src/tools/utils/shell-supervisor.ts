import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

interface ShellCommand {
  command: string;
  args: string[];
  cwd: string;
  shell?: string;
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
