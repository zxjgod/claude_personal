import { sanitizeTerminalText } from "../tui/terminal-width.js";

export function unknownConfigKeys(value: unknown, allowed: readonly string[]): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

// A plugin can be read by each component loader and again at reload.
const reportedDiskFields = new Set<string>();

export function warnUnknownDiskFields(
  file: string,
  value: unknown,
  allowed: readonly string[],
): void {
  for (const key of unknownConfigKeys(value, allowed)) {
    const diagnostic = JSON.stringify([file, key]);
    if (reportedDiskFields.has(diagnostic)) continue;
    reportedDiskFields.add(diagnostic);
    console.warn(
      `Warning: unsupported extension field ignored in ${sanitizeTerminalText(file)}: ${sanitizeTerminalText(key)}`,
    );
  }
}
