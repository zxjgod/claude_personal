import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { ccrPath } from "./workspace-config.js";

export interface SandboxPolicy {
  error?: string;
  enabled: boolean;
  network: "allow" | "deny";
  allowedDirectories?: string[];
  deniedCommands?: string[];
  native?: boolean;
}

const policySchema = z.strictObject({
  enabled: z.boolean(),
  native: z.boolean().optional(),
  network: z.enum(["allow", "deny"]).default("deny"),
  allowedDirectories: z.array(z.string().trim().min(1)).optional(),
  deniedCommands: z.array(z.string().trim().min(1)).optional(),
});

export function loadSandboxPolicy(workspaceRoot: string): SandboxPolicy {
  const file = ccrPath(workspaceRoot, "sandbox.json");
  try {
    // Distinguish an absent optional policy from a broken link or a file that
    // disappears after discovery. Every error after discovery refuses execution.
    const fileInfo = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!fileInfo) return { enabled: false, network: "deny" };
    if (!(fileInfo.isSymbolicLink() ? fs.statSync(file) : fileInfo).isFile())
      throw new Error("Expected a regular sandbox policy file");
    const value = policySchema.parse(
      JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")),
    );
    return {
      ...value,
      allowedDirectories: (value.allowedDirectories ?? ["."]).map((dir) =>
        path.resolve(workspaceRoot, dir),
      ),
    };
  } catch {
    return {
      enabled: true,
      network: "deny",
      error:
        "Sandbox policy .claude/sandbox.json is invalid or unreadable. Shell execution refused.",
    };
  }
}

export function requiresNativeSandbox(policy: SandboxPolicy): boolean {
  return policy.enabled && policy.native === true;
}
export function nativeSandboxSupported(): boolean {
  return process.platform === "win32";
}

/**
 * Normalize a command line for deny-matching. Quotes and the escape chars of
 * the host shells (`^` for cmd, backtick for PowerShell, `'` for bash) are
 * syntax noise that SPLIT a word for the parser — `c""url`, `c^u^rl`, `cu'rl'`
 * all run curl but evade a literal substring/word-boundary match. Stripping
 * them before matching closes that class of bypass at the cost of the odd
 * false deny, which is the right way to fail for a deny list.
 */
function normalizeForMatching(command: string): string {
  return command.replace(/["'^`]/g, "").toLowerCase();
}

function containsDirectory(root: string, cwd: string): boolean {
  try {
    const relative = path.relative(fs.realpathSync.native(root), cwd);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
  } catch {
    return false;
  }
}

export function sandboxViolation(
  policy: SandboxPolicy,
  command: string,
  cwd: string,
): string | undefined {
  if (policy.error) return policy.error;
  if (!policy.enabled) return undefined;
  const roots = policy.allowedDirectories ?? [cwd];
  let physicalCwd: string;
  try {
    physicalCwd = fs.realpathSync.native(cwd);
  } catch {
    return `Sandbox could not resolve working directory: ${cwd}`;
  }
  if (!roots.some((root) => containsDirectory(root, physicalCwd)))
    return `Sandbox denied working directory: ${cwd}`;
  const normalized = normalizeForMatching(command);
  if (policy.deniedCommands?.length) {
    // Word-boundary matching (Top10 follow-up A2): the old substring
    // `includes` over-matched — denying "rm" also killed "form" and "charm".
    // The command is split on shell syntax into word tokens; a single-word
    // pattern must equal a WHOLE token, a multi-word pattern must appear with
    // non-word boundaries on both sides. Over-matching quoted/escaped
    // fragments is already handled by normalizeForMatching above.
    const tokens = normalized.split(/[^a-z0-9_./\\:@+-]+/).filter(Boolean);
    for (const rawPattern of policy.deniedCommands) {
      const pattern = normalizeForMatching(rawPattern).trim();
      if (!pattern) continue;
      if (/\s/.test(pattern)) {
        const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(normalized)) {
          return "Sandbox denied command by policy.";
        }
      } else if (tokens.includes(pattern)) {
        return "Sandbox denied command by policy.";
      }
    }
  }
  if (
    policy.network === "deny" &&
    // The pattern list is a heuristic deny-list, not a capability boundary:
    // only the native runner (restricted token + job) provides real
    // enforcement, and it limits resources, not destinations. Beyond
    // curl/wget and the PowerShell web cmdlets, the list covers the package
    // managers whose install runs arbitrary code (npm i/ci — `i` is the
    // alias most one-liners use; pip3 is a separate word from pip and needs
    // its own `3?`; pnpm/yarn) and the classic certutil/bitsadmin download
    // vectors. Word boundaries keep `npm init` (i followed by n) passing.
    /\b(curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm|scp|ftp|git\s+(clone|fetch|pull)|npm\s+(i|ci|install|publish)|pnpm\s+(i|add|install)|yarn\s+(add|install)|pip3?\s+install|certutil\s+[-/]urlcache|bitsadmin\s+[-/]transfer|Start-BitsTransfer)\b/i.test(
      normalized,
    )
  )
    return "Sandbox denied network access by policy.";
  return undefined;
}
