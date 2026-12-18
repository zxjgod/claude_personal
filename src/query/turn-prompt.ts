import { DYNAMIC_BOUNDARY } from "../system-prompt.js";
import { canonicalToolKey } from "../tools/utils/official-names.js";
import { isPendingToolResult, type Message, type ToolContext } from "../types.js";
import type { LoopState } from "./loop-state.js";
import { recentShellExitCode } from "./shell-receipt.js";

// Only guide the next step after a settled batch. Never infer success
// from tool output, an earlier turn, or a mix of successes and refusals.
function nextStepHint(messages: Message[], incomplete: boolean, canRead: boolean): string {
  let start = messages.length;
  while (start > 0 && messages[start - 1].role === "tool") start--;
  const assistant = messages[start - 1];
  const calls = assistant?.role === "assistant" ? assistant.tool_calls : undefined;
  if (start === messages.length || calls?.length !== messages.length - start) return "";
  let wrote = false;
  for (let i = start; i < messages.length; i++) {
    const result = messages[i];
    const call = calls[i - start];
    if (
      result.role !== "tool" ||
      !call ||
      result.tool_call_id !== call.id ||
      result.isError !== false ||
      isPendingToolResult(result)
    )
      return "";
    const name = canonicalToolKey(call.function.name);
    if (result.name && canonicalToolKey(result.name) !== name) return "";
    if (
      calls.length === 1 &&
      canRead &&
      !incomplete &&
      (name === "bash" || name === "powershell") &&
      result.gitMove &&
      result.foregroundExitCode === 0
    )
      return " To edit the moved file, call Read on the new path now. Plan after it returns.";
    if (["edit", "write", "multi_edit"].includes(name)) wrote = true;
    else if (name !== "read") return "";
  }
  if (incomplete)
    return " The last batch was cut short. Keep confirmed results and resume only missing work.";
  if (wrote)
    return " When edits are complete, go directly to the requested checks. Use one exact foreground command per call and wait for a successful build before dependent tests.";
  return " Keep planning brief. When ready, send edits directly as tool calls.";
}

/** Render the changing part of an individual request, including retry-stable turn counts. */
export function turnPrompt(
  prompt: string,
  {
    baseContext,
    messages,
    state,
    maxTurns,
    editOutputLimit,
    queryDeadlineAt,
    previousModelResponseSeconds,
    previousToolTurnIncomplete = false,
    canRead = false,
  }: {
    baseContext: ToolContext;
    messages: Message[];
    state: LoopState;
    maxTurns: number;
    editOutputLimit?: number;
    queryDeadlineAt?: number;
    previousModelResponseSeconds: number;
    previousToolTurnIncomplete?: boolean;
    canRead?: boolean;
  },
): string {
  const { turnCount } = state;
  const worker = baseContext.subagentExecution;
  let requestSystemPrompt = prompt;
  const remainingSeconds =
    queryDeadlineAt === undefined
      ? undefined
      : Math.max(0, Math.ceil((queryDeadlineAt - Date.now()) / 1000));
  const hasTurnLimit = Number.isFinite(maxTurns);
  const remaining = Math.ceil(maxTurns - turnCount);
  const additionalDirectories = baseContext.allowedDirectories;
  const beforeStopReview =
    !state.stopHookActive && baseContext.hooks?.hasBlockingStopHook?.() === true;
  const stopReviewBudget = (beforeStopReview || state.stopHookActive) && hasTurnLimit;
  const finishingEdits = remaining <= 3 && editOutputLimit !== undefined && !stopReviewBudget;
  if (
    (hasTurnLimit ||
      remainingSeconds !== undefined ||
      additionalDirectories?.length ||
      beforeStopReview) &&
    !requestSystemPrompt.includes(DYNAMIC_BOUNDARY)
  )
    requestSystemPrompt += `\n\n${DYNAMIC_BOUNDARY}`;
  // Directory grants belong to the current process and tool context. A fork
  // inherits the base prompt; its own request describes only its own roots.
  if (additionalDirectories?.length)
    requestSystemPrompt += `\n\nAdditional working directories available to file tools for this request: ${JSON.stringify(additionalDirectories)}`;
  if (hasTurnLimit) {
    // Retries reuse turnCount.
    requestSystemPrompt += "\n\n[MODEL TURN BUDGET]\n";
    // Changing the system text invalidates the message prefix on each request.
    // Typed workers get an exact countdown when they need to wrap up.
    if (worker && !baseContext.subagentFork && remaining > 3) {
      requestSystemPrompt += `This invocation allows up to ${maxTurns} model turns. A countdown starts with 3 turns left.`;
    } else if (remaining === 1) {
      requestSystemPrompt +=
        "1 model turn remains, including this turn. Report verified progress and any unfinished work. A tool call can still run, with no further model turn to review its result or give a final answer.";
    } else {
      requestSystemPrompt += `${remaining} model turns remain, including this turn.`;
      if (editOutputLimit !== undefined) {
        requestSystemPrompt += ` This response has at most ${editOutputLimit} output tokens including tool arguments. If a batch won't fit, stop between complete calls and resume only unfinished changes.`;
        if (!stopReviewBudget)
          requestSystemPrompt += nextStepHint(messages, previousToolTurnIncomplete, canRead);
      }
      if (remaining <= 3)
        requestSystemPrompt += finishingEdits
          ? " If the requested changes are complete and verification is current, answer now using those results. Otherwise finish the required checks and reserve a turn to report."
          : " Plan verification now and leave a turn to review the results and report any unfinished work.";
    }
  }
  if (remainingSeconds !== undefined) {
    requestSystemPrompt += `\n\n[QUERY TIME BUDGET]\nAbout ${remainingSeconds} seconds remain for this query.`;
    // Do not ask for another edit or check after the turn guidance says to report.
    if (!finishingEdits)
      requestSystemPrompt +=
        " Use the remaining time to make the smallest complete change and run the required checks. Report any unfinished work accurately.";
  }
  if (
    remainingSeconds !== undefined &&
    (beforeStopReview || state.stopHookActive) &&
    previousModelResponseSeconds > 0
  ) {
    const unit = previousModelResponseSeconds === 1 ? "second" : "seconds";
    requestSystemPrompt += ` The previous model response took about ${previousModelResponseSeconds} ${unit}. Leave time for both tool execution and later model responses.`;
  }
  if (beforeStopReview) {
    requestSystemPrompt +=
      "\n\nA Stop hook is configured. Once the requested work and checks are complete, give a concise, complete answer with the evidence the user asked for. " +
      "Ending that response lets the hook run. It may request further work within the same budget. Leave time and turns to act on its feedback.";
    if (stopReviewBudget)
      requestSystemPrompt +=
        " The draft uses the current model turn. If review requests tools, each dependent tool batch needs another model turn, followed by a turn to interpret the last results and give the final answer. " +
        "For example, if review may require reading files and then rerunning a check, leave three more turns for review reads, the check, and the final answer.";
    const code = recentShellExitCode(messages);
    if (code === 0)
      requestSystemPrompt +=
        "\nThe latest foreground shell command exited with code 0. If the required checks are verified and their inputs are still current, submit the answer now to start Stop review. Use the confirmed results in your answer and rerun checks when changes or review instructions require it.";
    else if (code !== undefined)
      requestSystemPrompt += `\nThe latest foreground shell command exited with code ${code}. Use its output to identify what failed. After a repair, run the relevant check before reporting success.`;
  } else if (stopReviewBudget) {
    requestSystemPrompt +=
      "\n\nGroup independent review checks into one tool batch when supported. Complete dependent checks in order. Leave a model turn after the last batch to inspect its results and answer.";
  }

  return requestSystemPrompt;
}
