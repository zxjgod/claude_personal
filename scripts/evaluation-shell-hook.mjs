import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";

const decision = (permissionDecision, permissionDecisionReason) =>
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
      ...(permissionDecisionReason && { permissionDecisionReason }),
    },
  });

try {
  process.chdir(tmpdir());
  const [policyPath] = process.argv.slice(2);
  if (!policyPath) throw new Error("Missing shell policy");
  const policy = JSON.parse(readFileSync(policyPath, "utf8"));
  const input = JSON.parse(readFileSync(0, "utf8"));
  const command = input.tool_input?.command;
  const allowed =
    input.hook_event_name === "PreToolUse" &&
    ["Bash", "PowerShell"].includes(input.tool_name) &&
    Array.isArray(policy.commands) &&
    policy.commands.every((entry) => typeof entry === "string" && entry.trim()) &&
    typeof command === "string" &&
    policy.commands.includes(command) &&
    input.tool_input.run_in_background !== true;
  process.stdout.write(
    allowed
      ? decision("allow")
      : decision("deny", "Command is outside this evaluation's fixed command list"),
  );
} catch {
  process.stdout.write(decision("deny", "Evaluation shell policy could not be verified"));
}
