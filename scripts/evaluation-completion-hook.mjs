import { readFileSync } from "node:fs";

const reason = `Before finalizing, perform a focused completion audit against the original user requirements and the changed code, not just the visible tests. Enumerate the public entry points you changed and check each one's direct-call contract: wrong or missing types, empty values, numeric boundaries and values just outside them, intermediate arithmetic precision or overflow, error paths, and interactions with other modules as applicable. Compare validation and ownership across modules for duplicated or inconsistent rules, and inspect actual imports and exports. Check documentation, public types, and final-report requirements too. Stay within the original requirements: do not add speculative refactors or fix unrelated concerns; report those separately without changing code. If permitted, run focused probes without changing protected tests; otherwise reason through concrete inputs explicitly. If you find a defect, fix it and rerun the approved build and test commands. Do not modify tests or verifier files, and do not claim that visible tests alone prove completion. Then report the actual evidence or remaining uncertainty.`;

function reviewInstructions() {
  if (!process.argv[2]) return reason;
  const { readPaths, selfTestCommand } = JSON.parse(readFileSync(process.argv[2], "utf8"));
  return [
    "Complete the requested review within the current turn and time budgets.",
    `Use Read to inspect the final contents of ${readPaths.map((path) => JSON.stringify(path)).join(" and ")}.`,
    "If a repeated Read returns only a cache notice, request the relevant source lines by offset and limit.",
    "Compare observable behavior at the public entry points with what the regression tests actually assert.",
    "If a requirement is unmet, correct the implementation or the regressions you added within the original task permissions. Preserve the protected files.",
    `After inspecting the files and making any final edits, run the approved command ${JSON.stringify(selfTestCommand)} in the foreground and check its actual result. Then report what you verified.`,
  ].join(" ");
}

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(
    input.stop_hook_active
      ? "{}"
      : JSON.stringify({ decision: "block", reason: reviewInstructions() }),
  );
} catch {
  process.stdout.write(JSON.stringify({ decision: "block", reason }));
}
