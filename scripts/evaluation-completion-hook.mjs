import { readFileSync } from "node:fs";

const reason = `Before finalizing, perform a focused completion audit against the original user requirements and the changed code, not just the visible tests. Enumerate the public entry points you changed and check each one's direct-call contract: wrong or missing types, empty values, numeric boundaries and values just outside them, intermediate arithmetic precision or overflow, error paths, and interactions with other modules as applicable. Compare validation and ownership across modules for duplicated or inconsistent rules, and inspect actual imports and exports. Check documentation, public types, and final-report requirements too. Stay within the original requirements: do not add speculative refactors or fix unrelated concerns; report those separately without changing code. If permitted, run focused probes without changing protected tests; otherwise reason through concrete inputs explicitly. If you find a defect, fix it and rerun the approved build and test commands. Do not modify tests or verifier files, and do not claim that visible tests alone prove completion. Then report the actual evidence or remaining uncertainty.`;

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(
    input.stop_hook_active ? "{}" : JSON.stringify({ decision: "block", reason }),
  );
} catch {
  process.stdout.write(JSON.stringify({ decision: "block", reason }));
}
