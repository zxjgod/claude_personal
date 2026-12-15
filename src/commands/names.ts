import type { CommandCatalogEntry } from "./types.js";

/** Reserved by the session, so it has no row in the slash catalog. */
export const EXIT_COMMAND_NAME = "exit";

export function isExitInput(value: string): boolean {
  const line = value.trim().toLowerCase();
  return line === EXIT_COMMAND_NAME || line === `/${EXIT_COMMAND_NAME}`;
}

export function isSlashCommandName(name: string): boolean {
  return name.length > 0 && !/[\s\p{Cc}]/u.test(name);
}

/** Complete the command name only. Prefer an exact name, then keep catalog order. */
export function matchSlashCommands(
  buffer: string,
  commands: readonly CommandCatalogEntry[],
): CommandCatalogEntry[] {
  if (!buffer.startsWith("/") || /\s/.test(buffer)) return [];
  const query = buffer.slice(1).toLowerCase();
  // Never turn a complete /exit into a longer extension such as /exit-report.
  if (query === EXIT_COMMAND_NAME) return [];
  const matches = commands.filter((command) => command.name.toLowerCase().startsWith(query));
  const exactIndex = matches.findIndex((command) => command.name.toLowerCase() === query);
  if (exactIndex > 0) matches.unshift(...matches.splice(exactIndex, 1));
  return matches;
}
