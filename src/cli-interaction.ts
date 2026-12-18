import * as readline from "node:readline";
import { type CliInputReader, createCliInputReader } from "./cli-input.js";
import type { CommandCatalogEntry } from "./commands/types.js";
import { handleUrlElicitation, openExternalUrl } from "./external-url.js";
import type { ElicitationHandler, ElicitationRequest } from "./mcp/index.js";
import { createRawInputReader } from "./tui/cli-interactive.js";
import type { TuiStore } from "./tui/store.js";

/** Preserve the same inject/read queue for scheduled turns and typed input. */
export function createSessionInput(interactive: boolean, commands: CommandCatalogEntry[]) {
  if (interactive) return createRawInputReader({ commands });
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return { ...createCliInputReader(rl), close: () => rl.close() };
}

type Field = Parameters<TuiStore["askElicitation"]>[1][number];

function fieldsFor(request: ElicitationRequest): Field[] {
  const schema = request.requestedSchema ?? {};
  const properties = (
    schema.properties && typeof schema.properties === "object" ? schema.properties : {}
  ) as Record<string, Omit<Field, "name" | "required">>;
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(properties).map(([name, field]) => ({
    ...field,
    name,
    required: required.includes(name),
  }));
}

export function lineElicitation(askQuestion: CliInputReader["askQuestion"]): ElicitationHandler {
  return async (request) => {
    if (request.mode === "url")
      return handleUrlElicitation(request, {
        confirmOpen: async (url) =>
          /^y(?:es)?$/i.test(
            (await askQuestion(`\n${request.message}\nOpen ${url}? [y/N] `))?.trim() ?? "",
          ),
        open: openExternalUrl,
        confirmComplete: async () =>
          (await askQuestion("After completing authentication, type accept (or cancel): "))
            ?.trim()
            .toLowerCase() === "accept",
      });
    console.log(`\nMCP request: ${request.message}`);
    const content: Record<string, string | number | boolean | string[]> = {};
    for (const field of fieldsFor(request)) {
      const { name } = field;
      const hint = field.enum?.length ? ` [${field.enum.join("/")}]` : "";
      const raw = await askQuestion(`${field.title ?? name}${hint}: `);
      if (raw === null || raw.trim().toLowerCase() === "cancel") return { action: "cancel" };
      const value = raw.trim();
      if (!value && field.required) return { action: "decline" };
      if (!value) continue;
      if (field.enum && !field.enum.includes(value)) return { action: "decline" };
      if (field.type === "boolean") content[name] = /^(true|yes|y)$/i.test(value);
      else if (field.type === "number" || field.type === "integer") {
        const n = Number(value);
        if (
          !Number.isFinite(n) ||
          (field.type === "integer" && !Number.isInteger(n)) ||
          (field.minimum !== undefined && n < field.minimum) ||
          (field.maximum !== undefined && n > field.maximum)
        )
          return { action: "decline" };
        content[name] = n;
      } else if (field.type === "array")
        content[name] = value
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
      else content[name] = value;
    }
    return { action: "accept", content };
  };
}

export function tuiElicitation(
  store: Pick<TuiStore, "askConfirmation" | "askElicitation">,
): ElicitationHandler {
  return async (request) => {
    if (request.mode === "url")
      return handleUrlElicitation(request, {
        confirmOpen: (url) => store.askConfirmation(`${request.message}\nOpen ${url}?`),
        open: openExternalUrl,
        confirmComplete: () =>
          store.askConfirmation("After completing authentication in the browser, continue?"),
      });
    return store.askElicitation(request.message, fieldsFor(request));
  };
}
