import type { Tool } from "../../types.js";
import { InputValidationError } from "../registry.js";
import { normalizeOfficialParams } from "../utils/official-params.js";
import { AgentTool } from "./agent.js";

/** Compatibility export for callers that imported TaskTool directly. */
export const TaskTool: Tool = {
  ...AgentTool,
  name: "task",
  validateInput(input) {
    if (typeof input.description !== "string" || !input.description)
      throw new InputValidationError(
        "Invalid arguments: description: A short task description is required",
        "task",
      );
    return AgentTool.validateInput?.(input) ?? input;
  },
  call(input, context) {
    return AgentTool.call(normalizeOfficialParams("Agent", input), {
      ...context,
      legacyTask: true,
    });
  },
};
