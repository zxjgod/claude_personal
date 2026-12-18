// Boundary for the isolated TypeScript catalog relay, before any part of an
// assistant response is released to the CLI. The CLI still checks the workspace,
// file versions, read receipts, permissions and exact shell commands.
import { posix } from "node:path";

const tools = new Set(["bash", "powershell", "read", "glob", "grep", "edit", "write"]);
const fixtureFiles = new Set([
  ".gitignore",
  "README.md",
  "build.mjs",
  "package.json",
  "test.mjs",
  "tsconfig.json",
]);
const unsafeSource =
  /\b(?:(?:child_process|globalThis|WebSocket|XMLHttpRequest|__proto__)\b|node:|(?:require|eval|fetch|Function|import)\s*\(|process\s*(?:\.|\[)|(?:Deno|Bun)\.)/;
const externalImport = /\b(?:from|import)\s*["'](?!\.\/[a-zA-Z0-9_-]+(?:\.[jt]s)?["'])/;

function rejectionReason(tool, input) {
  if (!tools.has(tool)) return "unsupported-tool";
  if (!input || typeof input !== "object" || Array.isArray(input)) return "invalid-input";
  if (tool === "bash" || tool === "powershell") {
    if (typeof input.command !== "string") return "missing-command";
    if (
      input.run_in_background ||
      input.dangerouslyDisableSandbox ||
      input.cwd ||
      input.env ||
      input.directory ||
      input.working_directory
    )
      return "shell-options";
    // Command authorization remains with the fixed-command approval gate.
    return;
  }

  const fileTool = tool === "read" || tool === "write" || tool === "edit";
  const filePath = input.file_path ?? input.filePath;
  if (fileTool ? filePath == null && input.path != null : filePath != null && input.path == null)
    return "wrong-path-key";
  const raw = fileTool ? filePath : (input.path ?? ".");
  if (raw == null || raw === "") return "missing-path";
  if (typeof raw !== "string" || /[\0\r\n]/.test(raw)) return "invalid-path";
  if (["file_path", "filePath", "path"].some((k) => input[k] != null && input[k] !== raw))
    return "conflicting-paths";
  if (/^[a-z]:|^[/\\]/i.test(raw)) return "absolute-path";
  if (/\.\.[/\\]|(?:^|[/\\])\.\.$/.test(raw)) return "parent-traversal";
  const path = posix.normalize(raw.replaceAll("\\", "/")).replace(/\/$/, "");
  const source = /^src\/[a-z0-9_-]+\.ts$/i.test(path);
  if (tool === "edit" || tool === "write") {
    if (!source && path !== "README.md")
      return fixtureFiles.has(path) ? "protected-file" : "write-outside-fixture";
    const text = tool === "edit" ? (input.new_string ?? input.newString) : input.content;
    if (
      source &&
      typeof text === "string" &&
      (unsafeSource.test(text) || externalImport.test(text))
    )
      return "restricted-source";
  } else if (!source && !fixtureFiles.has(path) && (fileTool || ![".", "src"].includes(path))) {
    return "read-outside-fixture";
  }
  const pattern = tool === "glob" ? input.pattern : input.glob;
  if (typeof pattern === "string" && /(?:^[/\\]|:|\.\.|\.git(?:[/\\]|$)|\.claude\b)/i.test(pattern))
    return "restricted-glob";
}

// The only diagnostics accepted by the evaluator are generated here. Paths,
// arguments, provider tool IDs and parser error strings never enter this object.
class RepositoryToolRejection extends Error {
  constructor(gate, detail) {
    super(gate);
    this.detail = Object.freeze(detail);
  }
}

// Each query owns its own latch. A caught refusal must not allow a retry in
// the same query to release a prefix of the rejected response.
export function createRepositoryToolGuard(onRejection) {
  let rejected;
  return (calls, context) => {
    if (rejected) throw rejected;
    try {
      return checkRepositoryToolBatch(calls, context);
    } catch (error) {
      if (error instanceof RepositoryToolRejection) {
        rejected = error;
        onRejection(error.detail);
      }
      throw error;
    }
  };
}

/** calls are in wire order. rawArguments, when present, takes precedence over
 * the SDK's possibly repaired input snapshot. Return zero-based indices of
 * discarded fragments, never a batch of partially parsed tool arguments. */
export function checkRepositoryToolBatch(calls, { request, phase = "response", stopReason } = {}) {
  const incomplete = new Set();
  for (const [index, call] of calls.entries()) {
    const name = typeof call?.name === "string" ? call.name.toLowerCase() : "";
    const reject = (reason) => {
      const gate =
        reason === "shell-options" || reason === "missing-command"
          ? "unapproved-command"
          : "tool-scope";
      throw new RepositoryToolRejection(gate, {
        gate,
        reason,
        tool: tools.has(name) ? name : "unknown",
        call_index: index + 1,
        request: Number.isSafeInteger(request) && request > 0 ? request : null,
        phase: phase === "history" ? "history" : "response",
      });
    };
    let input = call?.input;
    if (call?.rawArguments !== undefined) {
      if (typeof call.rawArguments !== "string") reject("invalid-input");
      try {
        input = JSON.parse(call.rawArguments);
      } catch {
        if (phase === "response" && stopReason === "max_tokens") {
          incomplete.add(index);
          continue;
        }
        reject("malformed-json");
      }
    }
    const reason = rejectionReason(name, input);
    if (reason) reject(reason);
  }
  return incomplete;
}
